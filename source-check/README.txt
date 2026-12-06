WORKER GEREKTIRMEYEN GITHUB KAYNAK TESTI

Bu dizin mevcut yenileme kodundan bagimsizdir.
GitHub kaynak testi - Worker gerektirmez is akisi bu cozumleyiciyi
calistirir. WORKER_URL, CHECK_TOKEN veya MEDIA_TOKEN_SECRET gerektirmez.

Main'e bu dizin ya da source-check.yml degisiklikleri push edilince
baslar. Elle Actions > GitHub kaynak testi - Worker gerektirmez >
Run workflow ile de calistirilabilir.

Test yeni embed/API yanitindan medya adresini alir ve #EXTM3U listesini
kontrol eder. Tam adres results altinda gecici kalir; repoya veya
artefakta yazilmaz. Artefakta yalniz temizlenmis cross-env-report.json
alinir. Video oynatma veya Worker uzerinden erisim testi degildir.

Yerelde: node check-worker.mjs --source-only

AYRINTILI LOG
Her asama icin HTTP durumu, toplam sure, host, yonlendirme adimlari,
yanit basliklarinin gelis suresi, MIME turu ve bilinen sunucu ailesi
yazilir. Varsa Cloudflare ray/cache/challenge bilgisi ve Retry-After
saniyesi de gosterilir. Hata yanitlarindan en fazla 8 KiB metin ornegi
yalniz bilinen engel isaretlerini siniflandirmak icin okunur ve atilir.
Ham yanit, baslik dokumu, URL yolu/sorgusu veya cerez degeri yayinlanmaz.
Isaretler kesin engel nedeni ya da IP engeli kaniti degildir.

GitHub ozeti asama tablosunu ve duran asamayi gosterir. Ayni guvenli
ayrintilar cross-env-report.json artefaktinda da bulunur.

Cevrimdisi log/gizlilik ve m3u8 cozumleme testleri: npm test
Testlerde sentetik yanitlar kullanilir; dis kaynaga istek atilmaz.
