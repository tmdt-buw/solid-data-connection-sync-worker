"""Built-in provider recipes migrated from the existing health imports.
Network, credentials and Pod writes are owned by the worker RPC host.
"""

from __future__ import annotations

import argparse, base64, csv, datetime as dt, hashlib, io, json, math, mimetypes, os, re, sys, unicodedata, urllib.parse, zipfile

from typing import Any

WUPPERTAL_LAT = 51.2562

WUPPERTAL_LON = 7.1508

LOCATION_NAME = "wuppertal"

BBK_ARS = "051240000000"

BBK_MAPDATA_CHANNELS = ""  # e.g. "mowas,dwd,katwarn,biwapp"

SENSOR_RADIUS_KM = 10.0

SENSOR_INCLUDE_GEOJSON = True

PEGEL_RADIUS_KM = 40.0

PEGEL_MAX_STATIONS = 6

PEGEL_TIMESERIES = "W"

PEGEL_PERIOD = "P7D"

PEGEL_FORMATS = "json,csv"

UBA_CITY = "Wuppertal"

UBA_RADIUS_KM = 0.0

UBA_DATASETS = "airquality,measures"

UBA_INCLUDE_LOOKUPS = False

DWD_DAILY_RADIUS_KM = 20.0

DWD_MAX_DAILY_STATIONS = 5

DWD_CITY = "Wuppertal"

def now_utc() -> dt.datetime:
    return dt.datetime.now(dt.UTC)

def to_iso(value: dt.datetime) -> str:
    return value.astimezone(dt.UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")

def safe_segment(value: str, fallback: str = "resource") -> str:
    value = unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode("ascii")
    value = value.lower()
    value = re.sub(r"[^a-z0-9._-]+", "-", value)
    value = re.sub(r"-{2,}", "-", value).strip("-._")
    return value or fallback

def parse_csv_set(value: str | None) -> set[str]:
    if not value:
        return set()
    return {item.strip() for item in value.split(",") if item.strip()}

def ensure_container_url(url: str) -> str:
    url = url.strip()
    if not url:
        raise ValueError("Solid target container is empty.")
    return url if url.endswith("/") else f"{url}/"

def join_url(container: str, child: str) -> str:
    return urllib.parse.urljoin(ensure_container_url(container), child)

def content_type_for_filename(file_name: str, default: str = "application/octet-stream") -> str:
    lower = file_name.lower()
    if lower.endswith(".geojson"):
        return "application/geo+json"
    if lower.endswith(".json"):
        return "application/json"
    if lower.endswith(".csv"):
        return "text/csv; charset=utf-8"
    guessed, _ = mimetypes.guess_type(file_name)
    return guessed or default

def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

def max_bytes(args: argparse.Namespace) -> int:
    return args.max_resource_mb * 1024 * 1024

OPENMETEO_PROVIDER = "openmeteo"

OPENMETEO_WEATHER_API = "https://api.open-meteo.com/v1/forecast"

OPENMETEO_AIR_API = "https://air-quality-api.open-meteo.com/v1/air-quality"

OPENMETEO_CURRENT_WEATHER = (
    "temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,"
    "weather_code,wind_speed_10m,wind_gusts_10m"
)

OPENMETEO_HOURLY_WEATHER = (
    "temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,"
    "precipitation_probability,uv_index,wind_speed_10m,wind_gusts_10m"
)

OPENMETEO_DAILY_WEATHER = (
    "temperature_2m_max,temperature_2m_min,apparent_temperature_max,"
    "apparent_temperature_min,precipitation_sum,uv_index_max,wind_speed_10m_max"
)

OPENMETEO_CURRENT_AIR = "european_aqi,pm10,pm2_5,nitrogen_dioxide,ozone,uv_index,grass_pollen,birch_pollen"

OPENMETEO_HOURLY_AIR = (
    "european_aqi,pm10,pm2_5,nitrogen_dioxide,ozone,uv_index,"
    "grass_pollen,birch_pollen,mugwort_pollen,ragweed_pollen"
)

def build_url(base_url: str, params: dict[str, object]) -> str:
    clean_params = {key: value for key, value in params.items() if value not in {None, ""}}
    return f"{base_url}?{urllib.parse.urlencode(clean_params)}"

def refresh_openmeteo(args: argparse.Namespace, client: SolidClient) -> int:
    target_container = provider_target_container(args, OPENMETEO_PROVIDER)
    location = safe_segment(LOCATION_NAME)
    uploaded = 0
    weather_url = build_url(
        OPENMETEO_WEATHER_API,
        {
            "latitude": WUPPERTAL_LAT,
            "longitude": WUPPERTAL_LON,
            "current": OPENMETEO_CURRENT_WEATHER,
            "hourly": OPENMETEO_HOURLY_WEATHER,
            "daily": OPENMETEO_DAILY_WEATHER,
            "forecast_days": 7,
            "past_days": 1,
            "timezone": "Europe/Berlin",
        },
    )
    air_url = build_url(
        OPENMETEO_AIR_API,
        {
            "latitude": WUPPERTAL_LAT,
            "longitude": WUPPERTAL_LON,
            "current": OPENMETEO_CURRENT_AIR,
            "hourly": OPENMETEO_HOURLY_AIR,
            "forecast_days": 5,
            "past_days": 1,
            "timezone": "Europe/Berlin",
            "domains": "auto",
        },
    )
    for relative_path, source_url in [
        (f"weather/{location}-forecast.json", weather_url),
        (f"air-quality/{location}-air-quality.json", air_url),
    ]:
        data, _ = download_url(source_url, max_bytes(args), timeout=90)
        uploaded += int(upload_bytes(client, target_container, relative_path, data, content_type="application/json", overwrite=True))
    return uploaded

BBK_PROVIDER = "bbk"

BBK_API_BASE = "https://warnung.bund.de/api31"

def bbk_dashboard_url(ars: str) -> str:
    return f"{BBK_API_BASE}/dashboard/{ars}.json"

def bbk_warning_url(warning_id: str) -> str:
    return f"{BBK_API_BASE}/warnings/{warning_id}.json"

def bbk_mapdata_url(channel: str) -> str:
    return f"{BBK_API_BASE}/{channel}/mapData.json"

def bbk_warning_ids(dashboard: object) -> list[str]:
    ids: list[str] = []
    if isinstance(dashboard, list):
        for item in dashboard:
            if isinstance(item, dict) and item.get("id"):
                ids.append(str(item["id"]))
            elif isinstance(item, str):
                ids.append(item)
    return sorted(set(ids))

def refresh_bbk(args: argparse.Namespace, client: SolidClient) -> int:
    target_container = provider_target_container(args, BBK_PROVIDER)
    uploaded = 0
    dashboard = fetch_json(bbk_dashboard_url(BBK_ARS), timeout=60)
    uploaded += int(upload_json(client, target_container, f"dashboard/{BBK_ARS}.json", dashboard, overwrite=True))

    for warning_id in bbk_warning_ids(dashboard):
        source_url = bbk_warning_url(warning_id)
        relative_path = f"warnings/{safe_segment(warning_id)}.json"
        data, _ = download_url(source_url, max_bytes(args), timeout=60)
        uploaded += int(upload_bytes(client, target_container, relative_path, data, content_type="application/json", overwrite=True))

    channels = parse_csv_set(BBK_MAPDATA_CHANNELS)
    allowed = {"mowas", "dwd", "katwarn", "biwapp"}
    invalid = channels - allowed
    if invalid:
        raise ValueError(f"Unknown BBK mapData channels: {', '.join(sorted(invalid))}")
    for channel in sorted(channels):
        source_url = bbk_mapdata_url(channel)
        relative_path = f"mapdata/{safe_segment(channel)}.json"
        data, _ = download_url(source_url, max_bytes(args), timeout=60)
        uploaded += int(upload_bytes(client, target_container, relative_path, data, content_type="application/json", overwrite=True))
    return uploaded

SENSOR_PROVIDER = "sensor-community"

SENSOR_API_BASE = "https://data.sensor.community/airrohr/v1/filter"

def bounding_box(lat: float, lon: float, radius_km: float) -> tuple[float, float, float, float]:
    lat_delta = radius_km / 111.0
    lon_delta = radius_km / (111.0 * max(math.cos(math.radians(lat)), 0.1))
    north = lat + lat_delta
    south = lat - lat_delta
    east = lon + lon_delta
    west = lon - lon_delta
    return north, east, south, west

def sensor_url() -> str:
    north, east, south, west = bounding_box(WUPPERTAL_LAT, WUPPERTAL_LON, SENSOR_RADIUS_KM)
    return f"{SENSOR_API_BASE}/box={north:.6f},{east:.6f},{south:.6f},{west:.6f}"

def sensor_to_geojson(rows: list[dict[str, object]]) -> dict[str, object]:
    features: list[dict[str, object]] = []
    for row in rows:
        location = row.get("location")
        if not isinstance(location, dict):
            continue
        try:
            lat = float(str(location.get("latitude")))
            lon = float(str(location.get("longitude")))
        except (TypeError, ValueError):
            continue
        sensor = row.get("sensor") if isinstance(row.get("sensor"), dict) else {}
        values = row.get("sensordatavalues") if isinstance(row.get("sensordatavalues"), list) else []
        properties = {
            "timestamp": row.get("timestamp"),
            "sensor_id": sensor.get("id") if isinstance(sensor, dict) else None,
            "sensor_type": (
                sensor.get("sensor_type", {}).get("name")
                if isinstance(sensor, dict) and isinstance(sensor.get("sensor_type"), dict)
                else None
            ),
            "location_id": location.get("id"),
            "indoor": location.get("indoor"),
        }
        for value in values:
            if isinstance(value, dict) and value.get("value_type"):
                properties[str(value["value_type"])] = value.get("value")
        features.append(
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [lon, lat]},
                "properties": properties,
            }
        )
    return {"type": "FeatureCollection", "features": features}

def refresh_sensor_community(args: argparse.Namespace, client: SolidClient) -> int:
    target_container = provider_target_container(args, SENSOR_PROVIDER)
    timestamp = now_utc().strftime("%Y%m%dT%H%M%SZ")
    location = safe_segment(LOCATION_NAME)
    raw_path = f"measurements/{location}-{timestamp}.json"
    geojson_path = f"geojson/{location}-{timestamp}.geojson"
    data, _ = download_url(sensor_url(), max_bytes(args), timeout=90)
    uploaded = int(upload_bytes(client, target_container, raw_path, data, content_type="application/json", overwrite=False))
    if SENSOR_INCLUDE_GEOJSON:
        rows = json.loads(data.decode("utf-8"))
        uploaded += int(upload_json(client, target_container, geojson_path, sensor_to_geojson(rows), overwrite=False))
    return uploaded

PEGEL_PROVIDER = "pegelonline"

PEGEL_API_BASE = "https://www.pegelonline.wsv.de/webservices/rest-api/v2"

def haversine_km(lat: float, lon: float, center_lat: float | None = None, center_lon: float | None = None) -> float:
    center_lat = WUPPERTAL_LAT if center_lat is None else center_lat
    center_lon = WUPPERTAL_LON if center_lon is None else center_lon
    dlat = math.radians(lat - center_lat)
    dlon = math.radians(lon - center_lon)
    a = (
        math.sin(dlat / 2) ** 2
        + math.cos(math.radians(center_lat)) * math.cos(math.radians(lat)) * math.sin(dlon / 2) ** 2
    )
    return 6371 * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))

def pegel_stations_url() -> str:
    return f"{PEGEL_API_BASE}/stations.json?includeTimeseries=true&includeCurrentMeasurement=true"

def pegel_measurement_url(station_uuid: str, timeseries: str, file_format: str, period: str) -> str:
    return f"{PEGEL_API_BASE}/stations/{station_uuid}/{timeseries}/measurements.{file_format}?start={period}"

def load_pegel_stations() -> list[dict[str, object]]:
    payload = fetch_json(pegel_stations_url(), timeout=90)
    if not isinstance(payload, list):
        raise RuntimeError("Unexpected PEGELONLINE station response.")
    return [item for item in payload if isinstance(item, dict)]

def select_pegel_stations() -> list[dict[str, object]]:
    selected: list[dict[str, object]] = []
    for station in load_pegel_stations():
        try:
            lat = float(str(station.get("latitude")))
            lon = float(str(station.get("longitude")))
        except (TypeError, ValueError):
            continue
        station["distance_km"] = round(haversine_km(lat, lon), 3)
        if float(station["distance_km"]) <= PEGEL_RADIUS_KM:
            selected.append(station)
    selected.sort(key=lambda item: (float(item["distance_km"]), str(item.get("shortname") or "")))
    return selected[:PEGEL_MAX_STATIONS]

def pegel_station_timeseries(station: dict[str, object], requested: set[str]) -> list[str]:
    series = station.get("timeseries")
    if not isinstance(series, list):
        return []
    values: list[str] = []
    for item in series:
        if not isinstance(item, dict):
            continue
        shortname = str(item.get("shortname") or "")
        if not shortname:
            continue
        if requested and shortname not in requested:
            continue
        values.append(shortname)
    return sorted(set(values))

def refresh_pegelonline(args: argparse.Namespace, client: SolidClient) -> int:
    target_container = provider_target_container(args, PEGEL_PROVIDER)
    selected = select_pegel_stations()
    if not selected:
        print("No PEGELONLINE stations selected.", file=sys.stderr)
        return 0

    uploaded = 0
    uploaded += int(upload_json(client, target_container, f"stations/near-{safe_segment(LOCATION_NAME)}.json", selected, overwrite=True))
    requested_series = parse_csv_set(PEGEL_TIMESERIES)
    formats = parse_csv_set(PEGEL_FORMATS) or {"json"}
    invalid_formats = formats - {"json", "csv"}
    if invalid_formats:
        raise ValueError(f"Unsupported PEGELONLINE formats: {', '.join(sorted(invalid_formats))}")

    for station in selected:
        station_uuid = str(station.get("uuid") or "")
        station_slug = safe_segment(str(station.get("shortname") or station.get("longname") or station_uuid))
        for timeseries in pegel_station_timeseries(station, requested_series):
            for file_format in sorted(formats):
                relative_path = (
                    f"measurements/{station_slug}/"
                    f"{safe_segment(timeseries)}_{safe_segment(PEGEL_PERIOD)}.{file_format}"
                )
                source_url = pegel_measurement_url(station_uuid, timeseries, file_format, PEGEL_PERIOD)
                data, _ = download_url(source_url, max_bytes(args), timeout=90)
                content_type = "text/csv; charset=utf-8" if file_format == "csv" else "application/json"
                uploaded += int(upload_bytes(client, target_container, relative_path, data, content_type=content_type, overwrite=True))
    return uploaded

UBA_PROVIDER = "uba"

UBA_API_BASE = "https://luftdaten.umweltbundesamt.de/api/air-data/v3"

def parse_date(value: str | None) -> dt.date | None:
    if not value:
        return None
    return dt.datetime.strptime(value, "%Y-%m-%d").date()

def uba_date_range() -> tuple[str, str]:
    today = dt.date.today()
    yesterday = today - dt.timedelta(days=1)
    return yesterday.isoformat(), today.isoformat()

def fetch_uba_stations() -> tuple[list[str], dict[str, list[Any]]]:
    payload = fetch_json(f"{UBA_API_BASE}/stations/json", timeout=60)
    return list(payload["indices"]), dict(payload["data"])

def uba_station_to_object(station_id: str, row: list[Any], indices: list[str]) -> dict[str, Any]:
    station = {key: row[index] if index < len(row) else None for index, key in enumerate(indices)}
    station["station id"] = station_id
    return station

def uba_station_overlaps_range(station: dict[str, Any], date_from: dt.date, date_to: dt.date) -> bool:
    active_from = parse_date(station.get("station active from"))
    active_to = parse_date(station.get("station active to"))
    starts_before_end = active_from is None or active_from <= date_to
    ends_after_start = active_to is None or active_to >= date_from
    return starts_before_end and ends_after_start

def select_uba_stations(date_from: str, date_to: str) -> list[dict[str, Any]]:
    indices, rows = fetch_uba_stations()
    parsed_from = parse_date(date_from)
    parsed_to = parse_date(date_to)
    assert parsed_from is not None and parsed_to is not None

    selected: list[dict[str, Any]] = []
    for station_id, row in rows.items():
        station = uba_station_to_object(station_id, row, indices)
        try:
            lat = float(station["station latitude"])
            lon = float(station["station longitude"])
        except (TypeError, ValueError):
            continue
        station["distance_km"] = round(haversine_km(lat, lon), 3)
        keep = False
        if UBA_CITY and str(station.get("station city")) == UBA_CITY:
            keep = True
        if UBA_RADIUS_KM > 0 and station["distance_km"] <= UBA_RADIUS_KM:
            keep = True
        if keep and not uba_station_overlaps_range(station, parsed_from, parsed_to):
            keep = False
        if keep:
            selected.append(station)
    selected.sort(key=lambda item: (item["distance_km"], item["station id"]))
    return selected

def uba_url(dataset: str, station_id: str, date_from: str, date_to: str) -> str:
    query = urllib.parse.urlencode(
        {
            "date_from": date_from,
            "time_from": 1,
            "date_to": date_to,
            "time_to": 24,
            "station": station_id,
        }
    )
    return f"{UBA_API_BASE}/{dataset}/json?{query}"

def refresh_uba(args: argparse.Namespace, client: SolidClient) -> int:
    date_from, date_to = uba_date_range()
    target_container = provider_target_container(args, UBA_PROVIDER)
    datasets = parse_csv_set(UBA_DATASETS) or {"airquality", "measures"}
    invalid = datasets - {"airquality", "measures"}
    if invalid:
        raise ValueError(f"Unknown UBA datasets: {', '.join(sorted(invalid))}")

    stations = select_uba_stations(date_from, date_to)
    if not stations:
        print("No UBA stations selected.", file=sys.stderr)
        return 0

    uploaded = int(
        upload_json(
            client,
            target_container,
            f"stations/stations-{safe_segment(UBA_CITY or 'selected')}.json",
            stations,
            overwrite=True,
        )
    )

    if UBA_INCLUDE_LOOKUPS:
        for lookup in ["components", "scopes"]:
            relative_path = f"lookups/{lookup}.json"
            source_url = f"{UBA_API_BASE}/{lookup}/json"
            data, _ = download_url(source_url, max_bytes(args), timeout=60)
            uploaded += int(upload_bytes(client, target_container, relative_path, data, content_type="application/json", overwrite=True))

    for station in stations:
        station_id = str(station["station id"])
        station_code = safe_segment(str(station.get("station code") or station_id))
        for dataset in sorted(datasets):
            source_url = uba_url(dataset, station_id, date_from, date_to)
            relative_path = f"{dataset}/{station_code}_{date_from}_{date_to}.json"
            data, _ = download_url(source_url, max_bytes(args), timeout=90)
            uploaded += int(upload_bytes(client, target_container, relative_path, data, content_type="application/json", overwrite=True))
    return uploaded

DWD_PROVIDER = "dwd"

DWD_HEALTH_ALERTS: dict[str, str] = {
    "biowetter": "https://opendata.dwd.de/climate_environment/health/alerts/biowetter.json",
    "heat": "https://opendata.dwd.de/climate_environment/health/alerts/gt.json",
    "pollen": "https://opendata.dwd.de/climate_environment/health/alerts/s31fg.json",
    "uvi": "https://opendata.dwd.de/climate_environment/health/alerts/uvi.json",
}

DWD_DAILY_KL_BASE = (
    "https://opendata.dwd.de/climate_environment/CDC/"
    "observations_germany/climate/daily/kl/recent/"
)

DWD_DAILY_KL_STATIONS = f"{DWD_DAILY_KL_BASE}KL_Tageswerte_Beschreibung_Stationen.txt"

def refresh_dwd_health_alerts(args: argparse.Namespace, client: SolidClient) -> int:
    target_container = provider_target_container(args, DWD_PROVIDER)
    uploaded = 0
    for alert_name, source_url in sorted(DWD_HEALTH_ALERTS.items()):
        relative_path = f"health-alerts/{safe_segment(alert_name)}.json"
        data, _ = download_url(source_url, max_bytes(args), timeout=90)
        uploaded += int(upload_bytes(client, target_container, relative_path, data, content_type="application/json", overwrite=True))
    return uploaded

def parse_dwd_station_line(line: str) -> dict[str, Any] | None:
    parts = line.strip().split()
    if len(parts) < 8:
        return None
    station_id, date_from, date_to, height, lat, lon = parts[:6]
    if not (station_id.isdigit() and date_from.isdigit() and date_to.isdigit()):
        return None
    name = " ".join(parts[6:-1])
    availability = parts[-1]
    try:
        return {
            "station_id": station_id,
            "date_from": date_from,
            "date_to": date_to,
            "height_m": int(height),
            "lat": float(lat),
            "lon": float(lon),
            "name": name.strip(),
            "state": "",
            "availability": availability,
        }
    except ValueError:
        return None

def load_dwd_daily_stations(args: argparse.Namespace) -> list[dict[str, Any]]:
    data, _ = download_url(DWD_DAILY_KL_STATIONS, max_bytes(args), timeout=60)
    text = data.decode("latin-1", errors="replace")
    stations: list[dict[str, Any]] = []
    for line in text.splitlines():
        station = parse_dwd_station_line(line)
        if station:
            stations.append(station)
    return stations

def dwd_station_is_recent(station: dict[str, Any]) -> bool:
    try:
        date_to = dt.datetime.strptime(station["date_to"], "%Y%m%d").date()
    except (TypeError, ValueError):
        return False
    return date_to >= dt.date.today() - dt.timedelta(days=14)

def select_dwd_daily_stations(args: argparse.Namespace) -> list[dict[str, Any]]:
    selected: list[dict[str, Any]] = []
    for station in load_dwd_daily_stations(args):
        distance = haversine_km(station["lat"], station["lon"])
        station["distance_km"] = round(distance, 3)
        keep = distance <= DWD_DAILY_RADIUS_KM or bool(DWD_CITY) and DWD_CITY in station["name"]
        if keep and dwd_station_is_recent(station):
            selected.append(station)
    selected.sort(key=lambda item: (item["distance_km"], item["station_id"]))
    return selected[:DWD_MAX_DAILY_STATIONS]

def dwd_daily_zip_url(station_id: str) -> str:
    return f"{DWD_DAILY_KL_BASE}tageswerte_KL_{station_id}_akt.zip"

def extract_dwd_product_csv(zip_bytes: bytes) -> tuple[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as archive:
        csv_names = [name for name in archive.namelist() if name.lower().endswith(".txt")]
        product_names = [name for name in csv_names if "produkt" in name.lower()]
        selected_names = product_names or csv_names
        if not selected_names:
            raise RuntimeError("DWD daily ZIP contains no product TXT/CSV file.")
        csv_name = selected_names[0]
        if archive.getinfo(csv_name).file_size > 32 * 1024 * 1024:
            raise ValueError("DWD product exceeds limit")
        with archive.open(csv_name) as file_obj:
            data = file_obj.read(32 * 1024 * 1024 + 1)
            if len(data) > 32 * 1024 * 1024:
                raise ValueError("DWD product exceeds limit")
            return csv_name, data

def refresh_dwd_daily_climate(args: argparse.Namespace, client: SolidClient) -> int:
    target_container = provider_target_container(args, DWD_PROVIDER)
    selected = select_dwd_daily_stations(args)
    if not selected:
        print("No DWD daily climate stations selected.", file=sys.stderr)
        return 0

    uploaded = 0
    for station in selected:
        station_id = station["station_id"]
        station_dir = f"{safe_segment(station['name'])}-{station_id}"
        zip_bytes, _ = download_url(dwd_daily_zip_url(station_id), max_bytes(args), timeout=180)
        csv_name, csv_bytes = extract_dwd_product_csv(zip_bytes)
        relative_path = f"daily-climate/{station_dir}/{safe_segment(os.path.splitext(csv_name)[0])}.csv"
        uploaded += int(upload_bytes(client, target_container, relative_path, csv_bytes, content_type="text/csv; charset=utf-8", overwrite=True))
    return uploaded
