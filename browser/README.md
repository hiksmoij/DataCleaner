# DataCleaner in the browser

The public browser edition reads one CSV or XLSX file at a time, previews the source and result, and exports a separate file. It trims surrounding whitespace, removes wholly empty rows, and keeps the first of each group of exact duplicates after trimming. The metrics count removed rows and retained rows changed by trimming.

The free edition includes one valid personal file per browser profile. Failed imports and the supplied example leave the allowance available. Once the first file opens, editing options, switching sheets, and downloading remain available for that file in the same tab. The browser stores a single anonymous marker when the allowance is used. It processes the file and preview in memory, including offline after the page opens.

The public page's content policy disables network connections from the application and its worker. Hosting providers can log ordinary visits. The separate customer portal checks the license before each new file is opened and still processes only on the device.

## Build and test

Use Node.js 24.

```sh
npm ci
npm test
npm run build
npm exec -- playwright install chromium
npm run test:browser
```

Serve `dist/` through a static server to open it locally. GitHub Pages publishes that folder after the browser tests pass. The tests can also exercise the deployed app when `DATACLEANER_URL` is set to the public address.

## Files and limits

CSV import supports UTF-8, Windows-1250, comma, semicolon, and tab. XLSX import uses stored cell values from the selected worksheet. The first row supplies the headers. Uploads are limited to 5 MB, 50,000 data rows, 200 columns, and 250,000 cells. Compressed workbooks have a separate expansion limit. CSV exports use UTF-8 with a BOM and prefix formula-like text with an apostrophe. XLSX exports write literal text and typed numbers to a new worksheet.

SheetJS Community Edition 0.20.3 is vendored from the official release. Build-time packages are locked. The site delivers the resulting bundles and library notices from the same origin. [SheetJS package source](https://docs.sheetjs.com/docs/getting-started/installation/nodejs/)
