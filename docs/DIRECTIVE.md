# RESALE STUDIO — PRODUCTION READINESS DIRECTIVE

Review the existing application, complete source code, database migrations, README, deployment documentation, integration documentation and the December 15, 2026 Remaining Limitations report.

Do not rebuild the application from scratch.

The objective is to take the existing locally tested application and convert it into a reliable, deployed, production-ready operating system that a nontechnical resale business owner can use independently.

The user must not become responsible for debugging software, maintaining databases, correcting routine integration failures or performing unnecessarily complicated administrative tasks.

## 1. Governing requirements

- Preserve existing working functionality.
- Address every P1 limitation.
- Address every P2 limitation that affects financial accuracy, inventory accuracy, security or daily operational efficiency.
- Resolve straightforward P3 limitations while working on associated modules.
- Prioritize real usability over additional features.
- Do not report mocked functionality as working.
- Do not report automated tests as proof that external integrations work.
- Document exactly what has been verified and what still requires external credentials or physical equipment.
- Perform actual implementation rather than merely generating additional instructions.

## 2. Deployment and infrastructure

Establish the complete application infrastructure:

- GitHub source repository.
- Development Supabase project.
- Production Supabase project.
- Development deployment.
- Production Vercel deployment.
- Secure environment variables.
- Database migrations.
- Private storage buckets.
- Production authentication.
- Deployment protection.
- Migration tracking.
- Automated tests within CI/CD.
- Error monitoring.
- Scheduled jobs.
- Health monitoring.
- Backup and recovery procedures.

Use current supported Supabase authentication and API key standards rather than depending on credentials scheduled for deprecation.

Remove the first-person-to-sign-in ownership vulnerability.

The initial owner must be explicitly provisioned through a secure mechanism.

Disable unauthorized public registration.

Test actual authentication, session refresh, password reset, role restrictions and user removal.

Do not place real business data in development or preview environments.

## 3. Data integrity and financial accuracy

Treat financial accuracy as a core requirement rather than an optional enhancement.

Implement:

- Editable sale records with audit history.
- Correctable acquisition costs.
- Editable marketplace fees.
- Refund corrections and reversals.
- Purchase corrections.
- Order fulfillment status corrections.
- Buyer and shipping deadline corrections.
- Accurate sales import rollback.
- Reversal of associated inventory reservations and listing-removal tasks.
- Duplicate transaction protection.
- Duplicate bank reconciliation protection.
- Amount validation during manual reconciliation.
- Explicit accounting for inventory write-offs, donations and disposal.
- Configurable sales tax tracking.
- Separate sales revenue, marketplace payouts and cash receipts.
- Accurate seller-paid shipping expenses.
- Refunds, tips, shipping adjustments and carrier adjustments where supported by source data.

Do not silently ignore unsupported financial transaction types.

Instead, create an exception queue identifying transactions requiring review.

Unknown costs must remain unknown rather than being assumed to be zero.

All profitability calculations must indicate whether underlying records are complete, estimated or verified.

Create realistic accounting test scenarios and verify all resulting calculations manually against expected values.

## 4. Complete Whatnot workflows

Whatnot is the initial priority marketplace.

Review current official documentation and determine the actual seller account's available integration options.

Implement and verify the following wherever officially supported:

- Product synchronization.
- Product variants.
- Inventory quantities.
- Individual item identification.
- Listing preparation.
- Live show preparation.
- Orders.
- Sales transactions.
- Marketplace fees.
- Refunds.
- Shipping adjustments.
- Fulfillment records.
- Inventory reconciliation.

If API access is unavailable, create the best possible official CSV workflow.

CSV workflows must:

- Accept actual Whatnot reports.
- Import transactions without duplication.
- Identify unsupported or unmatched rows.
- Reconcile fees and shipping accurately.
- Provide previews before committing transactions.
- Support safe rollback.
- Match orders to actual physical inventory.

Do not assign an arbitrary physical inventory unit to a sale when several units could match.

Instead, allow the actual unit to be scanned during picking or fulfillment and permanently associate that unit with the order.

Implement an exception-resolution workflow for sales and listing discrepancies.

Provide clear indications when marketplace synchronization is automatic versus manual.

Do not implement prohibited marketplace automation or mechanisms for concealing commercial activity.

## 5. Cross-listing and inventory protection

The application must maintain one centralized view of available inventory.

Implement:

- Available inventory.
- Reserved inventory.
- Sold inventory.
- Returned inventory.
- Damaged inventory.
- Inventory on hold.
- Marketplace listing quantities.
- Individual listing associations.
- Outstanding listing update tasks.

Where authorized APIs permit it, synchronize inventory availability automatically.

Where marketplace integrations are unavailable, create prominent actionable tasks requiring the user to update external listings.

Include configurable email or push notifications for urgent double-selling risks.

Ensure sale cancellation, refund processing and sales import rollback correctly restore affected inventory and listing associations.

Prevent internal sales of held inventory unless the user explicitly overrides the hold.

## 6. Mobile-first usability

The owner's primary device will likely be an iPhone.

Optimize the following workflows for mobile use:

- Scan an inventory label.
- Capture actual item photographs.
- Scan a storage bin.
- Create individual items.
- Create batch inventory.
- Resolve missing item information.
- Review daily tasks.
- Prepare listings.
- Locate sold inventory.
- Confirm order packing.

Test:

- iOS Safari.
- iPad Safari.
- Progressive Web Application installation.
- Camera permissions.
- Barcode scanning.
- QR scanning.
- Photo capture.
- Large photo uploads.
- HEIC photographs.
- Poor network connectivity.
- Session persistence.

Implement a durable retry queue for failed uploads and temporarily interrupted workflows.

Convert HEIC photographs to compatible display copies while retaining the originals.

Do not require repeated logins or unnecessary manual navigation during normal operations.

## 7. Label printing and hardware

Create a complete production-ready labeling workflow.

Support:

- Sequential inventory ID labels.
- Batch-specific labels.
- Storage location labels.
- Purchase lot labels.
- Garment hangtags.
- Reprinting.
- Tracking whether a label has been printed.
- Printing only unprinted labels.
- Printing only items belonging to a selected batch.
- Standard 4 × 6-inch shipping labels.

Eliminate range-based printing errors when multiple users simultaneously create inventory.

Maintain PDF and CSV printing fallbacks.

Investigate documented wireless printing and supported manufacturer integrations.

Recommend exact compatible hardware based on the final workflow.

The hardware recommendation must distinguish between:

- Printing from an iPhone.
- Printing from an iPad.
- Printing from a Windows computer.
- Printing from a Mac.
- USB printing.
- Wireless printing.
- Direct application printing.
- PDF-based printing.

Do not recommend incompatible printers or proprietary label formats without documenting their restrictions.

The intended inventory workflow is:

Scan item → Photograph → Confirm details → Apply label → Scan bin → Done.

For historical inventory, support preprinted sequential labels so the user does not need to print a new label individually for every item.

## 8. AI functionality

Connect and verify the actual AI provider.

Implement and test:

- Product identification from photographs.
- Brand recognition.
- Size and label recognition.
- Receipt extraction.
- Suggested descriptions.
- Suggested listing titles.
- Relevant search keywords.
- Product categorization.
- Condition assessment suggestions.

Ensure AI suggestions never overwrite confirmed data without approval.

Do not fabricate product information, authenticity, condition or measurements.

Preserve genuine individual item photographs where marketplaces require them.

Support shared product attributes across identical items to reduce repetitive data entry.

Provide:

- Confidence indicators.
- Clear review requirements.
- Retry mechanisms.
- Usage limits.
- Cost monitoring.
- Manual fallback workflows.

A failure of the AI provider must not prevent inventory intake, sales recording or fulfillment.

## 9. Dashboard improvements

The owner's dashboard must answer five questions immediately:

1. What should I work on today?
2. Where is my inventory?
3. Am I making money?
4. How much money is tied up in inventory?
5. Is my backlog getting smaller?

Provide accurate metrics for:

- Cash available.
- Inventory investment.
- Total inventory units.
- Listed and unlisted inventory.
- Inventory aging.
- Sales.
- Gross profit.
- Operating profit.
- Cash flow.
- Sell-through.
- Marketplace performance.
- Supplier performance.
- Storage capacity.
- Missing acquisition costs.
- Outstanding reconciliation tasks.

Add pagination and server-side filtering wherever lists are currently capped or loaded in full.

Eliminate misleading partial totals.

Use one consistent business time zone throughout the application.

Add an owner-configurable time zone setting.

## 10. Backup and recovery

Implement complete business data protection.

Backups must include:

- Inventory records.
- Financial records.
- Sales records.
- Purchase records.
- Product photographs.
- Receipts.
- Uploaded invoices.
- Shipping labels.
- Listing associations.
- Storage locations.
- Audit history.
- Relevant application settings.

Database backups alone are insufficient.

Create automated or documented storage backup mechanisms.

Implement a tested restoration procedure.

Perform a complete practice restoration into a separate development environment.

Verify that restored photographs, documents, inventory and financial records remain associated correctly.

Use a backup retention policy appropriate for the business.

Do not declare recovery complete until a real restore has succeeded.

## 11. Historical inventory recovery

Make this the primary first-run experience.

The business already owns a substantial amount of disorganized inventory.

The owner must be able to begin organizing without first reconstructing six months of receipts and financial transactions.

The recovery workflow should be:

1. Create physical storage locations.
2. Print sequential inventory labels.
3. Apply a label to each physical item.
4. Scan the label.
5. Capture basic identifying information.
6. Scan the storage location.
7. Save the item.
8. Resolve missing photographs, product attributes and costs later.

Provide restricted helper accounts so temporary organizational assistants can perform this work without accessing private financial records.

Make backlog progress visible.

Support bulk creation and rapid intake of hundreds of identical or similar items.

Do not require a complete listing or verified acquisition cost before physically inventorying an item.

## 12. Production verification

Do not declare the application production-ready merely because automated tests pass.

Complete actual verification of:

- Production deployment.
- Development deployment.
- Supabase migrations.
- Production authentication.
- Private storage.
- Large uploads.
- Mobile workflows.
- Real AI requests.
- Marketplace report imports.
- Financial reconciliation.
- Backup restoration.
- User access restrictions.

Where external credentials or physical devices are required and unavailable, provide an exact list of the remaining requirements.

Once equipment and credentials are available, perform a supervised hardware acceptance test.

Test the application using a controlled inventory batch of 100 physical items.

The trial must demonstrate:

- Batch creation.
- Unique labels.
- Individual photographs.
- Accurate bin assignments.
- Search and retrieval.
- Listing preparation.
- Sale recording.
- Order fulfillment.
- Return processing.
- Profitability calculation.
- Backup and recovery.

Do not begin full historical inventory recovery until this trial succeeds.

## 13. Final deliverables

Provide:

- Production application URL.
- Development application URL.
- Secure source repository.
- Complete deployment documentation.
- Verified integration matrix.
- Final hardware shopping list.
- First-run checklist.
- Owner training guide.
- Temporary inventory assistant guide.
- Financial reconciliation guide.
- Backup and recovery documentation.
- Updated limitations report.
- Test results.
- Operating cost estimate.

Include a concise readiness matrix identifying each feature as:

- Verified in production.
- Verified in development.
- Awaiting physical hardware.
- Awaiting external credentials.
- Unavailable due to external platform restrictions.

The application should be handed over as a working business system rather than another software development project requiring the owner's ongoing involvement.

Focus on completion, reliability and simplicity.