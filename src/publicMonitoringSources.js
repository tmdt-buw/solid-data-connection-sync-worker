// Fixed public sources mirrored from Environmental Monitoring's config files.
// Requests cannot add arbitrary URLs to this allowlist.
const pod = "https://solid-community-server.tmdt.info/";
export const isImportHistorySource = url => /^https:\/\/solid-community-server\.tmdt\.info\/gesundestal\/public\/(?:sensor_[^/]+|fetch-data-bicycle\/bicycle_[^/]+)\.json$/.test(url);
export const PUBLIC_MONITORING_SOURCES = [
  ...[
    "0628ce98-ad6e-4380-a771-5f5a1900af8a", "0febd747-f3e5-4211-909e-0fcb114468f5",
    "17757d3f-0ad5-4146-bbbf-5352587ee403", "1ee34332-5e84-4c29-9fe7-0a91d1307b10",
    "36ca0cd6-d04f-4b1a-a8cf-484a335b108e", "60d3c1f6-6a18-439c-900b-a34aac5d56ea",
    "61c5c898-769a-4224-90bd-c40fbe7bcc10", "6bbb7350-11bf-404a-b220-bc6f3ce2f7d5",
    "6d824639-7500-4497-9b53-9177539d63fd", "7faf036c-3809-4d24-b170-9aae602a2892",
    "96f843f5-f650-46cd-afb9-fcce9088f179", "9d340037-207c-4273-8484-f86030a50fa1",
    "9e29c8ce-72b0-429d-bc7b-6045e7dc06c3", "a4e0b41f-50a2-4542-9ef7-784a6351553b",
    "b18930b1-4124-4c33-96ce-5de01aa28655", "b95d43ba-1b33-49ee-8b5a-db680f20c2fa",
    "b9f85181-3f91-4ad9-93ec-063b1ba94137", "cb08995f-3bc1-4279-b2c9-9344c1aae504",
    "da29251a-36f6-4b9a-8525-bdf938ab4ba3", "f7870253-b6c4-4526-8141-891fb65f9fcb",
    "fb9d111a-6657-4ec8-8b50-335bf402fdce",
  ].map((id) => `${pod}gesundestal/public/sensor_${id}.json`),
  ...[
    "Bachstrasse_768bdf5f-6848-4350-aa31-3b2f1893318b",
    "Hardtufer_743b199f-ae18-4e52-b886-fba543ad4049",
    "Hofkamp_82378d79-79cc-4dc1-9623-c58a25a44c61",
    "Nordbahntrasse_Bahnhof_Loh_18f572a5-2ae8-4594-bbfd-9ed0b65a605a",
    "Nordbahntrasse_Viadukt_Wichlinghausen_980d5aad-946a-4826-951f-d8bbdc2c4b39",
  ].map((id) => `${pod}gesundestal/public/fetch-data-bicycle/bicycle_${id}.json`),
  `${pod}solidtestpod/public/weatherstation_garden.json.gz`,
  `${pod}dbtest_65c/Wetterstation_42111.json`,
  "https://api.open-meteo.com/v1/forecast?latitude=51.256&longitude=7.15&current=temperature_2m,relative_humidity_2m,pressure_msl,wind_speed_10m,uv_index&timezone=Europe%2FBerlin",
  "https://air-quality-api.open-meteo.com/v1/air-quality?latitude=51.256&longitude=7.15&current=nitrogen_dioxide,european_aqi,us_aqi&timezone=Europe%2FBerlin",
];
