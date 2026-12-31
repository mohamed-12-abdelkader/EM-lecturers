# Vendored libraries

Self-contained builds used by the WhatsApp campaigns module. They ship with the
repository so `npm run build` and the running server work without installing
extra packages. Keep this folder next to `dist/` when deploying.

| Folder | Library | Version | Source |
| --- | --- | --- | --- |
| `xlsx/` | SheetJS (`xlsx.js` with `dist/cpexcel.js`) | 0.20.3 | https://cdn.sheetjs.com/ |
| `libphonenumber-js/` | libphonenumber-js (`bundle/libphonenumber-max.js`) | 1.13.19 | https://www.npmjs.com/package/libphonenumber-js |

`libphonenumber.d.ts` only declares the subset of the API this project uses.
