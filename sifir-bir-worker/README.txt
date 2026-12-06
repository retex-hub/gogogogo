SIFIR BIR - BLUFLIX

Site: https://sifir-bir-deneme.bfmonkey.workers.dev/
Sayfada sezon ve bolum secilir; mevcut Bluflix oynaticisi kullanilir.

Harici player icin kalici giris:
https://sifir-bir-deneme.bfmonkey.workers.dev/sifir-bir.m3u8?bolum=s01e01
Bolum parametresi s02e02 gibi degistirilir.

Site oynaticisi her acilista yeni cozulmus adrese bagli, sifrelenmis
3 dakikalik /watch.m3u8 baglantisi alir. Alt HLS kaynaklari da sifreli
ve surelidir. Video VOD olarak sure, sarma cubugu ve +/-10 saniye
kontrolleriyle acilir. Tanimli site/player yollarinin disi 404 doner.

SOURCE_CONFIG: kaynak kokenleri, izinli CDN hostlari ve bolum eslemesi.
PLAYBACK_SECRET: 32 bayt rastgele anahtarin 64 haneli hex bicimi.
Ikisi de Cloudflare Secrets icindedir; repoya yazilmaz.
GitHub kaynak testi SOURCE_CONFIG Actions secret degerini kullanir.

Onceki commitlerdeki metinler kozmetik temizlikle silinmez.
Tarayicida oynayan bir videonun ag istekleri kullanici tarafindan
gorulebilir; sureli baglantilar kalici kaynak adresini gizler.
