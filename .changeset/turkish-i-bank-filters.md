---
"better-payment": patch
---

Match bank and card family names written with Turkish capitals in `commissionRouter` and `routing`: `'Ziraat'` now matches `'ZİRAAT'`, and `'Yapı Kredi'` matches `'YAPI KREDİ'`. Such rate lines and rules were skipped before

<!-- docs -->
en: **Bank names with Turkish capitals:** the [commission router](/docs/plugins/commission-router) and [routing](/docs/plugins/routing) filters now match `'Ziraat'` with `'ZİRAAT'` and `'Yapı Kredi'` with `'YAPI KREDİ'`. Such rate lines and rules were skipped before.
tr: **Türkçe büyük harfli banka adları:** [komisyon yönlendirici](/docs/plugins/commission-router) ve [yönlendirme](/docs/plugins/routing) filtreleri artık `'Ziraat'` ile `'ZİRAAT'`, `'Yapı Kredi'` ile `'YAPI KREDİ'` adlarını eşleştirir. Bu oran satırları ve kurallar önceden atlanıyordu.
