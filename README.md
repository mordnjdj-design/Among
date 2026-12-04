# سيرفر الريلاي للعبة

## تشغيل محلي
node server.js        # المنفذ 8080، بدون أي مكتبات (Node 18+)
node test.js          # اختبار تلقائي

## رفعه ليشتغل من الهاتف
ارفع مجلد relay_server على Render / Railway / Fly.io كـ Node (Start command: node server.js).
بعدها خذ العنوان (مثل https://skeld.onrender.com) وضعه في اللعبة من: إعداد السيرفر.
اختر أقرب منطقة جغرافية للاعبين لأن هذا يحدد سرعة الاستجابة.

## أندرويد
في Project > Export > Android فعّل صلاحية INTERNET.
