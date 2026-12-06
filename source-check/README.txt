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
