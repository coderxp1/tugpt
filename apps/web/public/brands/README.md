# Provider brand assets

Official provider logo files live here and are served as `/brands/<id>.svg`.
When a permitted official asset is added, register it in `LOGO_ASSETS` in
`src/lib/connect-ui/catalogue.ts` — the marketplace logo component then
renders the asset instead of the brand-colour wordmark fallback.

Only add assets whose use complies with the provider's brand/trademark
guidelines, obtained from the provider's own brand pages, press/brand kits
or official developer-documentation asset libraries. Do not hotlink
external logo URLs, do not scrape logos from third-party logo sites, and
do not modify the assets (no recolouring, cropping or re-typesetting).

## Provenance of the assets in this folder

All assets below were downloaded on 2026-12-10 from the provider's own
domains, unmodified, in the provider's official format (SVG).

| File | Provider / product | Source (official) | Guideline basis |
| --- | --- | --- | --- |
| `google.svg` | Google Calendar (the `google` registry provider connects Calendar today) | Google CDN (`www.gstatic.com/images/branding/productlogos/calendar_2026/...`), the current official product icon as served on workspace.google.com | Google Brand Resource Center, "Product co-branding": product icons may be shown in a grid of compatible products, unmodified, with our own brand more prominent and no implied endorsement. The Google "G" logo is *not* used: Google's guidance restricts it to non-business reference use. |
| `gmail.svg` | Gmail | Google CDN (`productlogos/gmail_2026/...`) | Same as above (Google product icon guidelines via the Brand Resource Center). |
| `google-drive.svg` | Google Drive | Google CDN (`productlogos/drive_2026/...`) | Same as above. |
| `google-docs.svg` | Google Docs | Google CDN (`productlogos/docs_2026/...`) | Same as above. |
| `google-sheets.svg` | Google Sheets | Google CDN (`productlogos/sheets_2026q3/...`) | Same as above. |
| `microsoft.svg` | Microsoft 365 | Microsoft Office CDN (`res-1.cdn.office.net`, Fabric CDN: `assets/brand-icons/product/svg/m365_48x1.svg`) | Microsoft Fluent UI "M365 product icons" library (developer.microsoft.com/en-us/fluentui), Microsoft's official developer asset source for the product icons; nominative use to identify the product, no implied endorsement. |
| `outlook-mail.svg` | Outlook | Microsoft Office CDN (`outlook_48x1.svg`) | Same as above. |
| `excel.svg` | Excel | Microsoft Office CDN (`excel_48x1.svg`) | Same as above. |
| `teams.svg` | Microsoft Teams | Microsoft Office CDN (`teams_48x1.svg`) | Same as above. |
| `onedrive.svg` | OneDrive | Microsoft Office CDN (`onedrive_48x1.svg`) | Same as above. |
| `sharepoint.svg` | SharePoint | Microsoft Office CDN (`sharepoint_48x1.svg`) | Same as above. |
| `jira.svg` | Jira | Atlassian Design logo library (`atlassian.design/foundations/logos`, `jira_app.zip` → `Jira_logo_light.svg`) | Atlassian Trademark Guidelines: product logos may be used, sourced from an official Atlassian site and unmodified, to identify that a product is designed for / compatible with Atlassian's products. |
| `confluence.svg` | Confluence | Atlassian Design logo library (`confluence_app.zip` → `Confluence_logo_light.svg`) | Same as above. |
| `github.svg` | GitHub | GitHub Brand Toolkit (`brand.github.com/GitHub_Logos.zip` → `GitHub_Lockup_Black.svg`), linked from github.com/logos | GitHub's logo page expressly permits using a permitted GitHub logo "to inform others that your project integrates with GitHub"; logo used unmodified, in black as specified, less prominent than our own brand. |
| `zoho.svg` | Zoho (Zoho CRM) | Zoho's own web CDN (`www.zohowebstatic.com/.../zoho-logo-web.svg`), the corporate logo Zoho serves on zoho.com; see also zoho.com/branding | Zoho Branding Guidelines / official branding kit (zoho.com/branding-kit.html): the Zoho logo and product logos are published for download from the official branding kit; used unmodified, colours as provided. |
| `odoo.svg` | Odoo | Odoo CDN (`odoocdn.com/.../assets/svg/odoo_logo.svg`), the logo served by Odoo's brand assets page | Odoo Brand Assets page (odoo.com/page/brand-assets) publishes the logo with usage rules: don't recreate it, use only the colours provided, keep clear space, minimum height 20px (the marketplace renders it at up to 42px). Partner/community badges on that page are *not* used — they are restricted to partners/members. |

## Providers that intentionally keep the wordmark fallback

| Provider | Reason (checked 2026-12-10) |
| --- | --- |
| Salesforce | Salesforce's Trademark & Copyright Usage Guidelines (salesforce.com/company/legal/intellectual-property): "Most uses require specific written permission"; third-party logo use requires a signed Permission Form approved by the Salesforce Brand team. No self-serve asset for this use — wordmark kept until permission is granted. |
| Slack | Slack Brand Terms of Service (slack.com/terms-of-service/slack-brand): "Most uses require a specific written license", and the logo rules include "Don't distribute or otherwise make available our logos, marks or assets". Logos are distributed via Salesforce's Widen DAM for licensed uses. Shipping the file inside a product would distribute it — wordmark kept. |
| HubSpot | HubSpot's Technology Partner Branding Guidelines (hubspot.com/partners/technology/branding-guidelines): partners must use partner badges; the HubSpot company logo/sprocket requires submitting a design mockup for approval (7–10 business days) before use. No approved use in place — wordmark kept. |
| Notion | Notion publishes its brand page/media kit inside a Notion workspace (notion.com/brand) with no publicly downloadable logo asset for third-party product use that could be verified. Wordmark kept rather than scraping the logo from Notion's site chrome or a third-party logo site. |
| GitLab | No single official brand asset was designated for this catalogue; the entry keeps the wordmark tile. Revisit if GitLab is promoted from "coming soon" to a live integration. |
| Custom APIs | Generic TuGPT concept, not a third-party brand — no logo exists; the wordmark tile is the correct presentation. |
| WhatsApp | Meta distributes WhatsApp brand assets only through its Brand Resource Center (account/permission gated); no self-serve official asset for this use could be obtained. The marketplace entry keeps the wordmark tile, in TuGPT's own ink/signal-yellow tile colours rather than a third-party brand colour (design conformance direction: no colours beyond the TuGPT palette). Revisit when WhatsApp is promoted from "coming soon" to a live integration. |
