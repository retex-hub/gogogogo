KAYNAK ERISIM TESTI

Calistirma: node check-worker.mjs --source-only

SOURCE_CONFIG ortam secret'i zorunludur. Kaynak kokeni, embed kokeni,
izinli CDN hostlari ve bolum eslestirmeleri bu JSON yapilandirmasindan
okunur. config.json sadece genel sinirlari, native profilini ve secili
bolum kodunu tutar. Gercek alan adlari ve adresler depoya yazilmaz.

Embed sayfasindan yeni literal API parametreleri ve cerezler alinir;
sonuc #EXTM3U listesi olarak dogrulanir. Gecici adres yalniz ignored
results/stream-url-private.txt icinde kalir. Video parcasi indirilmez.

Log, ozet ve cross-env-report.json asama/HTTP/sure/MIME/engel isaretleri
icerir. Kaynak hostlari yerine source/embed/cdn/edge rolleri yazilir.
Ham yanitlar, adresler, kaynak yapilandirmasi, cerez veya token degerleri
yayinlanmaz. Hata yanitindan en fazla8KiB siniflandirma ornegi okunur.
Isaretler kesin engel nedeni ya da IP engeli kaniti degildir.

Genel ayri Worker kontrolu icin WORKER_URL ve en az32karakter CHECK_TOKEN
ile node check-worker.mjs calistirilabilir. Bu mod Authorization ile
korunan genel /check ucunu bekler; oynatma Worker'inin ucu degildir.

Cevrimdisi test: npm test
Testler .example.invalid sentetik alan adlari ve taklit yanitlar kullanir;
gercek sunuculara baglanmaz. Gercek yapilandirma olmadan uretim testi
istek atmadan configuration_error ile durur.
