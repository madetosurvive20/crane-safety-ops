Put the company's tenant file here as `company.json` (start from
`tenants/pilot-crane.json`), and set `TENANT_FILE=/config/company.json` in
`deploy/.env`. The folder is mounted read-only into the app. Check it first
with `TENANT_FILE=deploy/company/company.json npm run validate`.
