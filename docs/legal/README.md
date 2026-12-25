# Legal documents

**Every document here is a draft for counsel.** None is legal advice, and none may be used with a customer until counsel approves it (go-live checklist L1–L3).

| Document                       | File (served by the web app)                               | Who accepts it                 | Laws it addresses                                                                |
| ------------------------------ | ---------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| Data Processing Agreement      | `apps/web/public/legal/dpa-2026-12-25.html`                | Every organisation (org owner) | DPDP Act 2023 (school = data fiduciary, we = processor); general processor terms |
| US Student Data Privacy Terms  | `apps/web/public/legal/us-student-privacy-2026-12-25.html` | US organisations (org owner)   | FERPA (school official), COPPA (school consent), SOPIPA, CCPA (service provider) |
| Privacy notice (India)         | `apps/web/public/legal/privacy-notice-in.html`             | Shown to people, not accepted  | DPDP Act 2023                                                                    |
| Privacy notice (United States) | `apps/web/public/legal/privacy-notice-us.html`             | Shown to people, not accepted  | FERPA, COPPA, CCPA and state student-privacy laws                                |

## Questions for counsel

1. **Lock-out.** Should an organisation that has not accepted a new DPA version lose access, and after what notice? Today the product only lists outstanding documents to the org owner (ADR 0015 section 8).
2. **Sub-processors.** The draft DPA lists sub-processors and gives 30 days' notice, with a right to object, before adding or replacing one. Is that list complete and the notice period right?
3. **Breach notification.** The deadlines we commit to the school, and who notifies the Data Protection Board (India) and parents (US state laws).
4. **Deletion.** The draft DPA commits to deleting a school's data within 30 days of its confirmed request when it leaves, with backups expiring within a further 30 days. Is that acceptable under each law and each contract?
5. **US billing contacts in India** (plan Q9): billing contacts of US schools are held by the control plane in India. No student data is.
6. **Children under 13 (COPPA).** We rely on the school's consent on behalf of parents, for educational use only. Confirm the wording and the limits.

## When counsel approves a document

1. Copy the approved text into a new file named with the approval date, for example `dpa-2027-02-01.html`, without the draft banner. Never edit an accepted version in place: organisations accepted exactly that text.
2. Add the new version to `apps/api/src/legal/documents.ts` (key, version = the date, path).
3. Deploy. Every org owner then sees the new version as outstanding at `/settings/legal`, and accepts it. Each acceptance is recorded in `app.legal_acceptance` with time, person and IP, and audited.
4. Keep the old files: they are the record of what earlier acceptances meant.

Privacy notices are not accepted, so they are updated in place. Show the "last updated" date at the top, and tell users about material changes.
