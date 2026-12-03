# Generate AI Report (Node.js / PDFKit)

This replaces the previous Python proposal. Use the existing Node backend.

## Install
1. Replace the existing horse catalog JS module with horseCatalog.js (keep the original filename if it differs).
2. Put reportSources.js in the SAME directory as that module.
3. Replace the existing Horse Profile DynamicTable.jsx with the provided full component.
4. Keep the current route registration, authorization middleware and loadAiAgent callback. Route: POST /api/ai/horse-catalog.
5. Keep SPORTS_API, ANTHROPIC_API_KEY, HORSE_CATALOG_MODEL (if configured), and existing package.json. No Python service or new npm dependencies. Requires Node 20+ (built-in fetch and AbortSignal.any), and existing pdfkit dependency; if missing run npm install pdfkit and commit package.json and lockfile.
6. Ensure outbound HTTPS to the existing Railway API and blandfordbloodstock.tech; server-side requests do not forward end-user cookies. Optional unavailable feeds are disclosed. If endpoints require auth, configure an approved server-to-server access method.
7. Deploy the backend first. The server deadline is 220 seconds; frontend deadline is 240 seconds. Check any shorter proxy timeout. Existing one-hour cache is preserved for complete reports only.

## Testing
node test-report.js path/to/AMBIENCE_Complete_AI_Report_Data.json
The test uses the uploaded snapshot, not live APIs; it checks data normalization and AI input and optionally renders a PDF when pdfkit is installed. Test file is optional; do not deploy it. Node syntax checks and fixture/AI payload tests passed. Live API, Claude call, and PDFKit rendering not verified in the execution environment (pdfkit unavailable).

## Data behavior
Seven original report sections retained; four additional narrative and evidence sections cover sales, sectionals, strides, entries. Data coverage is included. Supplementary results matched by horse code or exact DOB/pedigree if code absent; meeting/Racing TV matched by known date and course, with non-runners excluded from Racing TV. Dam-based sales matched on sire, year and sex; duplicate transactions merged conservatively. Race level pars, field medians and individual splits retained. Historical split segments and provider-specific FSP differences are explicitly distinguished. Up to 14 latest matched sectional runs (same profile limit), 60 supplementary local/RTV records; primary career figures unchanged. No private tracking comments retrieved.
