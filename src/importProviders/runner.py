"""Trusted recipes; all HTTP and Pod I/O goes through the worker, never a shell."""
import base64
import datetime as dt
import hashlib
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import urllib.parse
import health

SOURCE = {}


def rpc(message):
    print(json.dumps(message, separators=(',', ':')), flush=True)
    answer = json.loads(sys.stdin.readline())
    if not answer.get('ok'):
        raise RuntimeError('Import operation failed')
    return answer


def download(url, max_bytes=32 * 1024 * 1024, *, headers=None, timeout=90):
    result = rpc({'op': 'fetch', 'url': url, 'headers': headers or {}, 'timeout': min(timeout, 180)})
    data = base64.b64decode(result['data'], validate=True)
    if len(data) > max_bytes:
        raise ValueError('Source exceeds size limit')
    return data, hashlib.sha256(data).hexdigest()


def fetch_json(url, *, timeout=90):
    return json.loads(download(url, timeout=timeout)[0])


def upload_bytes(client, target_container, relative_path, data, *, content_type=None, overwrite=False):
    url = urllib.parse.urljoin(target_container, relative_path)
    if not url.startswith('https://import.invalid/'):
        raise ValueError('Invalid relative output path')
    if relative_path.endswith(('.json', '.geojson')):
        json.loads(data)  # Never replace a valid resource with an error page.
    rpc({'op': 'write', 'path': url.removeprefix('https://import.invalid/'),
         'data': base64.b64encode(data).decode(), 'type': content_type or health.content_type_for_filename(relative_path),
         'mode': 'replace' if overwrite else 'create'})
    return True


def upload_json(client, target_container, relative_path, payload, *, overwrite=False):
    return upload_bytes(client, target_container, relative_path,
                        json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode(),
                        content_type='application/json', overwrite=overwrite)


def append(path, rows, timestamp_fields, key_fields):
    rpc({'op': 'append', 'path': path, 'rows': rows,
         'timestampFields': timestamp_fields, 'keyFields': key_fields})


def udsp():
    rows = json.loads(download(SOURCE['sourceUrl'], headers={'NGSILD-Tenant': SOURCE['tenant']})[0])
    if not isinstance(rows, list) or not rows:
        raise ValueError('Missing UDSP entities')
    for row in sorted(rows, key=lambda value: value.get('id', '')):
        sid = row.get('id', '').removeprefix('urn:ngsi-ld:')
        if not sid:
            raise ValueError('Missing sensor identity')
        path = 'sensor_' + urllib.parse.quote(sid, safe='') + '.json'
        append(path, [row], ['https://context.udsp.wuppertal.de/smartdatamodels-fields.jsonld#/definitions/dateObserved', 'timeStamp'], [])


def bicycle():
    devices = {item['name']: item['id'] for item in SOURCE['devices']}
    replacements = {'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'Ä': 'Ae', 'Ö': 'Oe', 'Ü': 'Ue', 'ß': 'ss', ' ': '_', ':': '', '/': '_'}
    for name, device in devices.items():
        rows = fetch_json(f'https://element-iot.com/api/v1/devices/{device}/readings?limit=100&sort=measured_at&sort_direction=desc')
        if isinstance(rows, dict):
            rows = next((rows[k] for k in ['body', 'data', 'items', 'results', 'readings', 'packets'] if isinstance(rows.get(k), list)), None)
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError('Invalid Element IoT records')
        for old, new in replacements.items():
            name = name.replace(old, new)
        name = ''.join(c for c in name if c.isalnum() or c in '_-.')
        append(f'bicycle_{name}_{device}.json', rows,
               ['measured_at', 'transceived_at', 'created_at', 'updated_at', 'timestamp', 'time'],
               ['id', 'uuid', 'packet_id', 'reading_id'])


def main():
    global SOURCE
    request = json.loads(sys.stdin.readline())
    SOURCE = request['source']
    for key, target in [('latitude', 'WUPPERTAL_LAT'), ('longitude', 'WUPPERTAL_LON'),
                        ('locationName', 'LOCATION_NAME'), ('regionCode', 'BBK_ARS'), ('city', 'UBA_CITY')]:
        if key in SOURCE:
            setattr(health, target, SOURCE[key])
    if 'city' in SOURCE:
        health.DWD_CITY = SOURCE['city']
    radius = {'sensor-community':'SENSOR_RADIUS_KM', 'pegelonline':'PEGEL_RADIUS_KM',
              'uba':'UBA_RADIUS_KM', 'dwd-daily-climate':'DWD_DAILY_RADIUS_KM'}
    if 'radiusKm' in SOURCE:
        setattr(health, radius[request['provider']], SOURCE['radiusKm'])
    if 'maxStations' in SOURCE:
        setattr(health, 'PEGEL_MAX_STATIONS' if request['provider']=='pegelonline' else 'DWD_MAX_DAILY_STATIONS', SOURCE['maxStations'])
    health.fetch_json = fetch_json
    health.download_url = download
    health.upload_bytes = upload_bytes
    health.upload_json = upload_json
    health.provider_target_container = lambda args, provider: 'https://import.invalid/' + provider + '/'
    recipes = {'udsp': udsp, 'bicycle': bicycle}
    for name in ['openmeteo', 'bbk', 'sensor-community', 'pegelonline', 'uba', 'dwd-health-alerts', 'dwd-daily-climate']:
        fn = getattr(health, 'refresh_' + name.replace('-', '_'))
        recipes[name] = lambda fn=fn: fn(SimpleNamespace(max_resource_mb=32), None)
    recipes[request['provider']]()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        import traceback
        frames = traceback.extract_tb(error.__traceback__)
        site = frames[-1]
        print(type(error).__name__ + " at " + Path(site.filename).name + ":" + str(site.lineno), file=sys.stderr)
        # No URLs, query secrets, response bodies or credentials in child logs.
        print('Provider recipe failed.', file=sys.stderr)
        sys.exit(1)
