"""Public station adapters. Network/Pod I/O remains in the managed import RPC.

Only measured columns are imported. Missing values, forecasts, future values
and ambiguous local timestamps must never become observations.
"""
import csv
import datetime as dt
import io
import json
import math
from pathlib import Path
import urllib.parse
import zipfile
from zoneinfo import ZoneInfo

STATIONS = json.loads(Path(__file__).with_name('environmental-stations.json').read_text())
UTC = dt.timezone.utc
BERLIN = ZoneInfo('Europe/Berlin')
UNITS = {'air_temperature': 'Cel', 'relative_humidity': '%', 'wind_speed': 'm/s',
         'wind_direction': 'deg', 'precipitation': 'mm', 'water_level': 'cm',
         'discharge': 'm3/s', 'water_temperature': 'Cel'}
RANGES = {'air_temperature': (-90, 65), 'relative_humidity': (0, 100),
          'wind_speed': (0, 150), 'wind_direction': (0, 360), 'precipitation': (0, 2000),
          'water_level': (-1000, 100000), 'discharge': (0, 1000000), 'water_temperature': (-5, 60)}

def number(value, metric):
    if value is None or isinstance(value, bool):
        return None
    try:
        value = float(str(value).strip().replace(',', '.'))
    except (ValueError, TypeError):
        return None
    lo, hi = RANGES[metric]
    return value if math.isfinite(value) and lo <= value <= hi else None

def local_time(value):
    naive = dt.datetime.strptime(value, '%d.%m.%Y %H:%M')
    a, b = naive.replace(tzinfo=BERLIN, fold=0), naive.replace(tzinfo=BERLIN, fold=1)
    if a.utcoffset() != b.utcoffset() or a.astimezone(UTC).astimezone(BERLIN).replace(tzinfo=None) != naive:
        return None
    return a.astimezone(UTC)

def collect(station_id, lookback_days, download, now=None):
    station = STATIONS[station_id]
    now = now or dt.datetime.now(UTC)
    start = now - dt.timedelta(days=lookback_days)
    observations = {}

    def add(when, metric, value, source, interval=None):
        value = number(value, metric)
        if value is None or when is None or not start <= when <= now:
            return
        timestamp = when.astimezone(UTC).isoformat(timespec='seconds').replace('+00:00', 'Z')
        row = observations.setdefault(timestamp, {'station': {k: station[k] for k in
            ['id', 'name', 'latitude', 'longitude', 'provider', 'kind', 'locationAccuracy']},
            'observedAt': timestamp, 'measurements': {}})
        row['measurements'][metric] = {'value': value, 'unit': UNITS[metric], 'sourceUrl': source}
        if interval:
            row['measurements'][metric]['intervalSeconds'] = interval

    if station.get('portal'):
        kind = 'P' if station['kind'] == 'water' else 'W'
        url = 'https://hochwasserportal.wupperverband.de/?' + urllib.parse.urlencode(
            {'ajax': 'MapData', 'id': station['portal'] + '-' + kind, 'stationGroupId': 'null'})
        data = json.loads(download(url)[0])
        fields = [('Wasserstand', 'water_level', 'cm'), ('Abfluss', 'discharge', 'm³/s'),
                  ('Wassertemperatur', 'water_temperature', '°C')] if kind == 'P' else [
                  ('Lufttemperatur', 'air_temperature', '°C'), ('Niederschlag', 'precipitation', 'mm')]
        for label, metric, unit in fields:
            series = data.get(label, {})
            if not series:
                continue
            columns = series.get('lines', [])
            if label not in columns or not isinstance(series.get('last'), (int, float)) or series.get('unit') != [unit]:
                raise ValueError('Missing or changed measured series')
            column = columns.index(label)
            if column == 0:
                raise ValueError('Invalid measured column')
            for row in series.get('data', []):
                if len(row) <= column or not isinstance(row[0], (int, float)):
                    continue
                # Rain chart dates are interval starts. Only completed measured
                # days are imported, never forecast columns or today's partial sum.
                end = row[0] + 86400 if metric == 'precipitation' else row[0]
                if end <= series['last']:
                    add(dt.datetime.fromtimestamp(end, UTC), metric, row[column], url,
                        86400 if metric == 'precipitation' else None)

    for metric, info in station.get('series', {}).items():
        span = start.isoformat(timespec='seconds').replace('+00:00', 'Z') + '/' + now.isoformat(timespec='seconds').replace('+00:00', 'Z')
        url = 'https://fluggs.wupperverband.de/sws5/api/timeseries/' + str(info['id']) + '/getData?' + urllib.parse.urlencode({'timespan': span})
        data = json.loads(download(url)[0])
        if not isinstance(data.get('values'), list):
            raise ValueError('Missing observation array')
        for row in data['values']:
            timestamp = row.get('timestamp')
            if isinstance(timestamp, (int, float)) and math.isfinite(timestamp):
                add(dt.datetime.fromtimestamp(timestamp / 1000, UTC), metric, row.get('value'),
                    'https://fluggs.wupperverband.de/sws5/api/timeseries/' + str(info['id']), info.get('intervalSeconds'))

    if station.get('csv'):
        url = station['csv']
        rows = list(csv.reader(io.StringIO(download(url)[0].decode('latin1')), delimiter=';'))
        header = next((r for r in rows if r and r[0].strip() == 'Kanal:'), None)
        units = next((r for r in rows if r and r[0].strip() == 'ME:'), None)
        expected = [('Lufttemperatur', 'air_temperature', '°C'), ('Luftfeuchte', 'relative_humidity', '%'),
                    ('Windgeschwindigkeit', 'wind_speed', 'm/s'), ('Windrichtung', 'wind_direction', '°')]
        if not header or not units:
            raise ValueError('Missing weather CSV header')
        columns = [(header.index(label), metric, unit) for label, metric, unit in expected]
        if any(units[i].strip() != unit for i, _, unit in columns):
            raise ValueError('Unexpected weather units')
        for row in rows:
            if not row or len(row[0]) != 16:
                continue
            try:
                when = local_time(row[0])
            except ValueError:
                continue
            for i, metric, _ in columns:
                if len(row) > i:
                    add(when, metric, row[i], url, 1800)

    if station.get('dwd'):
        url = 'https://opendata.dwd.de/climate_environment/CDC/observations_germany/climate/hourly/air_temperature/recent/stundenwerte_TU_' + station['dwd'] + '_akt.zip'
        with zipfile.ZipFile(io.BytesIO(download(url)[0])) as archive:
            files = [f for f in archive.infolist() if f.filename.startswith('produkt_tu_stunde_') and f.filename.endswith('.txt')]
            if len(files) != 1 or files[0].file_size > 32 * 1024 * 1024:
                raise ValueError('Invalid DWD archive')
            rows = csv.DictReader(io.StringIO(archive.read(files[0]).decode('latin1')), delimiter=';')
            rows.fieldnames = [k.strip() for k in rows.fieldnames]
            for row in rows:
                if int(row['STATIONS_ID']) != int(station['dwd']):
                    raise ValueError('DWD station mismatch')
                when = dt.datetime.strptime(row['MESS_DATUM'].strip(), '%Y%m%d%H').replace(tzinfo=UTC)
                add(when, 'air_temperature', row['TT_TU'], url, 3600)
                add(when, 'relative_humidity', row['RF_TU'], url, 3600)

    if not observations:
        raise ValueError('No measured observations in requested window')
    return [observations[key] for key in sorted(observations)]

def run(source, download, rpc):
    rows = collect(source['station'], source['lookbackDays'], download)
    rpc({'op': 'append', 'path': source['station'] + '.json', 'rows': rows,
         'timestampFields': ['observedAt'], 'keyFields': [], 'allowHistorical': True})
