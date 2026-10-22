import unittest,datetime as dt,json,sys,io,zipfile
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]/'src/importProviders'))
import environmental as e

NOW=dt.datetime(2026,10,22,12,tzinfo=dt.timezone.utc)
class EnvironmentalTests(unittest.TestCase):
 def test_forecasts_nulls_future_and_unfinished_rain_are_excluded(self):
  t=int((NOW-dt.timedelta(hours=1)).timestamp())
  data={'Lufttemperatur':{'lines':['time','Lufttemperatur','Prognose'],'unit':['°C'],'last':t,'data':[[t-3600,None,99],[t,12,40],[t+900,25,30]]},
        'Niederschlag':{'lines':['time','Niederschlag','Vorhersage'],'unit':['mm'],'last':t,'data':[[t-86400,3,50],[t,9,80],[t+86400,0,70]]}}
  rows=e.collect('wupper-barmen',3,lambda u:(json.dumps(data).encode(),''),NOW)
  self.assertEqual(len(rows),1);self.assertEqual(rows[0]['measurements']['air_temperature']['value'],12)
  self.assertEqual(rows[0]['measurements']['precipitation']['value'],3)
  self.assertEqual(rows[0]['measurements']['precipitation']['intervalSeconds'],86400)
 def test_dst_ambiguity_and_invalid_numbers(self):
  self.assertIsNone(e.local_time('25.10.2026 02:30'))
  self.assertIsNone(e.local_time('29.03.2026 02:30'))
  self.assertEqual(e.local_time('22.10.2026 00:00').isoformat(),'2026-10-21T22:00:00+00:00')
  for value in [None,True,'','nan','-999','101']:self.assertIsNone(e.number(value,'relative_humidity'))
  self.assertEqual(e.number('0','precipitation'),0)
 def test_wind_direction_and_decimal_comma_csv(self):
  data='Station:;Wuppertal\nKanal:;Lufttemperatur;;Luftfeuchte;;Windgeschwindigkeit;;Windrichtung;\nME:;°C;;%;;m/s;;°;\n22.10.2026 00:00;10,5;;75;;2,2;;270;\n'
  rows=e.collect('bundesallee',3,lambda u:(data.encode('latin1'),''),NOW)
  self.assertEqual(rows[0]['measurements']['air_temperature']['value'],10.5)
  self.assertEqual(rows[0]['measurements']['wind_speed']['unit'],'m/s')
 def test_dwd_utc_missing_sentinels_and_station_identity(self):
  def archive(station):
   data=io.BytesIO()
   with zipfile.ZipFile(data,'w') as z:z.writestr('produkt_tu_stunde_example.txt',f'STATIONS_ID;MESS_DATUM;QN_9;TT_TU;RF_TU;eor\n{station};2026102123;1;9.7;-999;eor\n')
   return data.getvalue(),''
  rows=e.collect('dwd-05717-hourly',3,lambda u:archive(5717),NOW)
  self.assertEqual(rows[0]['observedAt'],'2026-10-21T23:00:00Z');self.assertNotIn('relative_humidity',rows[0]['measurements'])
  with self.assertRaises(ValueError):e.collect('dwd-05717-hourly',3,lambda u:archive(9999),NOW)
if __name__=='__main__':unittest.main()
