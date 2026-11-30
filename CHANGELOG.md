## [1.1.9] (2026-11-30)

### Features

- Login downloads only the last 6 months of services, completions, archive, invoices, transactions and leases
- Added "Download Archives" feature setting: the Update button downloads the full history when enabled
- Added Change Password modal to the user menu

### Bug fixes

- New service and lease IDs are checked against the server, so records outside the local cache (older, soft-deleted or created on another device) are no longer overwritten

### Security

- Fixed npm audit vulnerabilities (34 → 7): upgraded React Router to v7 (open redirect fix), updated all Capacitor packages to the latest v7 (core, android, cli 7.6.11; camera 7.0.5; share 7.0.4), updated `eslint-plugin-import-x` and transitive dependencies
- Remaining, fixable only upstream: `@grpc/grpc-js` pinned by Firebase (used only by Firestore's Node build, not bundled in the web or Android app), and `glob`/`minimatch` required by `workbox-build` 7.4.1 (build-time only)

### Maintenance

- Updated packages and test packages

## [1.1.8] (2026-11-30)

### Features

- Signatures are stored in a separate `signatures` collection and loaded only when printing, which reduces the startup download; local caches reset after the migration (`scripts/migrate-signatures.mjs`)

## [1.1.7] (2026-03-04)

### Features

- Added HTTPS support for Development mode
- Added core pages for Users, Types, Transactions, Shops, Services and Leases
- Added extended invoice modal
- Added Android project (Capacitor)
- Added Data Isolation Mode setting (shop or user based), including transactions
- Added bar chart and bucket filtering to Logs
- Added hosting information settings
- Added loading progress to the loading screen
- Added language and theme selector to the login page
- Added initial Firestore security rules

### Improvements

- Reduced network load with composite queries and lower data usage
- Extended item removal methods in the Recycle Bin
- Firestore batch writes respect the maximum operation count
- Updated tax handling

### Bug fixes

- Missing storage bucket no longer breaks page load
- Fixed navigation links
- Fixed labor fee rounding
- Fixed type category column
- Fixed redundant call in Recycle Bin bulk delete

### Security

- Patched jsPDF DoS vulnerability, updated jsPDF and Vite, fixed npm vulnerabilities

## [1.1.6] (2025-08-08)

### Bug fixes

- Fixed Items, Parts and About test suites
- Fixed security vulnerabilities in npm packages and upgraded React from 19 RC to the stable 19.0.0 version
- Fixed user deletion issue
- Fixed Multiselect 'undefined' bug
- Fixed translation for "Are you sure you wish to delete this Part?"
- Fixed ordering issue after editing or deleting Parts
- Fixed editing row in Parts and Items table when it is ordered/filtered
- Fixed "Please select" initial option in Safari (select tag)
- Fixed invalid creation date, date and shop display in Invoices
- Fixed shop value in the Items table
- Fixed PDF page height calculation

### Features

- Added Playwright E2E tests into tests/e2e
- Added Shop filter to ImportShopData Modal
- PageHead extendable
- Added type filters to Services
- Added max limits to Transactions page
- Added bulk selection to Recycle Bin
- Added Leasing module (Leases menu, rental and return forms)
- Added Transactions module: entries on part storage changes, labor fee, quantity and charts
- Added activity logging and Logs page
- Added Reports page, separated from Transactions, with chart filters
- Added Inventory modal
- Item and Part prices can differ per shop
- Added generic core pages and modals (Parts page)
- Added Confirm and Alert modals
- Added Terms and Conditions page, linked from the login page
- Added extended fields and filters to the invoice modal, and created time to invoices
- Moved optional modules into Feature Settings
- Added customer-based translation overrides
- Optimized the UI for mobile and tablet

## [1.1.5] (2025-01-29)

### Features

- Added Service coloring on success status
- Added table length limit to improve rendering performance
- Removed Service status ant Guaranteed from table, and added shop
- Added compact UI to tables
- Added Shop filter to Services
- Added Active filter to Services
- Added Local Backup to Settings
- Added creation and completed date to Invoices
- Service page orders entries by descending

## [1.1.4] (2025-01-05)

### Bug fixes

- Fixed CSRF Protection in PHP build
- UI/UX updated in signature boxes in service forms
- Updated service ID generation by modulus to ignore site overlap
- Comma in type fixed in service list
- Service Completion form saving fixed when no service cost or type selected
- Low storage alert indicated wrong total number fixed
- Improved responsiveness of the tables

### Features

- Added About page link to the footer
- Added new PHP based Media browser to StoreItems and StoreParts
- Added Notes page as "Invoices"
- Added Diagnostic page to Services for troubleshooting

### Deprecation

- Firebase Storage functionality deprecated along with VITE_FIREBASE_STORAGE_BUCKET .env variable

### Removals

- Removed Update from ZIP function in About page

## [1.1.3] (2024-11-26)

### Bug fixes

- Optimized data loading, updating and missing data cases
- Fixed refresh deleted data from DB

### Features

- Added permanent caching solution for Firebase Storage images to reduce load time and refresh

## [1.1.2] (2024-11-21)

### Bug fixes

- Removed Shop filtering from Recycle Bin
- Update button fixed in Header menu
- User assigned to specific shop had parts, and items empty fixed
- Assets contain version in order to avoid caching issues.

### Features

- Users can be assigned to multiple shops

## [1.1.1] (2024-11-13)

### Bug fixes

- Firebase Auth error handling improved
- ShopModal regexp validation fixed
- Signature border is more visible
- Comma prefix issue fixed in StyledMultiSelect

### Features

- Multiselect box changed to List of checkboxes in Service forms
- TableViewComponent support multi selection
- Import Shop Data dialog added to Shop list
- Item and Part deleted only in case when we remove from all shops

## [1.1.0] (2024-11-04)

### Bug fixes

- Parts and Items page fixes: [(84317ad)](https://github.com/Reterics/storager/commit/84317ad6049b30a32d65b61dff1cb7163ed979c2)
  - fix: Assigned shop value
  - fix: Low storage alert boolean
  - test: Increased storage coverage

- Service Management: [(fb7f732)](https://github.com/Reterics/storager/commit/fb7f73203672c4cc2e767f235c22a988cf401039)
  - fix: Completion form does not close service anymore
  - fix: Service form history loads the right form now
  - fix: Completion form didn't have default description before
  - fix: Service form stays editable after completion form is done
  - fix: Completion form print view enabled
  - fix: Service and Completion form must be signed
  - fix: Service id generation fixed (counting deleted ones)

- GeneralModal:
  - fix: Save button resets if the validation failed (onClick -> false) [(448dce9)](https://github.com/Reterics/storager/commit/448dce9188c7f087429f4016b18dd0145e4e53a9)
  - fix: Validation updates on Item, Part and UserModal [(ce85ff8)](https://github.com/Reterics/storager/commit/ce85ff89a35fa4ae3ff3c38f7ce9780efc59c710)

- Footer: [(fb7f732)](https://github.com/Reterics/storager/commit/fb7f73203672c4cc2e767f235c22a988cf401039)
  - fix: translation for light mode
  - feat: compact design

### Features

- **Recycle bin**: Initial delete won't remove the data from Firestore [(8bcfbde)](https://github.com/Reterics/storager/commit/8bcfbdefdf54cca2441fbd6973e3559d1a0ff2c1)
