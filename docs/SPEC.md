# PROJECT: RESALE STUDIO

## 1. Project objective

Design, develop, test and deploy a production-ready, private, mobile-first resale business management application called Resale Studio.

The application will be used primarily by Kaitlyn, who operates an apparel, footwear, accessories and general merchandise resale business from home.

The business has accumulated tens of thousands of dollars of inventory over approximately six months. It includes both unique items and large quantities of identical or similar products. Existing inventory is disorganized, historical financial records are incomplete, and the current workflow requires excessive manual effort.

The application must solve these problems through an intuitive, highly automated operating system that combines:

- Inventory management
- Warehouse location management
- Barcode and QR code labeling
- Mobile photography
- AI-assisted product identification
- Listing preparation
- Marketplace integrations
- Purchase and receipt management
- Order fulfillment
- Business accounting
- Profitability analysis
- Inventory liquidation
- Live-selling preparation
- Business performance dashboards

The primary objective is to reduce administrative work, improve profitability, reclaim physical space, reduce inventory accumulation and allow the owner to operate independently.

Do not build an overly complicated enterprise ERP. Build the sophistication of an ERP underneath an exceptionally simple consumer-facing experience.

## 2. Technology architecture

Preferred technology stack:

- Next.js with TypeScript
- React
- Tailwind CSS
- shadcn/ui components
- Supabase PostgreSQL
- Supabase Auth
- Supabase Storage
- Supabase Row Level Security
- Vercel deployment
- Progressive Web Application support
- Mobile camera integration
- Barcode and QR scanning
- Server-side AI integrations
- Background processing and scheduled synchronization where supported

Ensure the system works on iPhone, iPad and desktop computers.

The application must be installable on a mobile home screen.

Use secure authentication and private image storage. Never expose API keys, supplier receipts or financial information publicly.

Provide separate production and development environments.

## 3. User experience and design

Design the application to resemble a premium fashion resale application, not accounting software.

Use a warm, sophisticated boutique aesthetic featuring:

- Warm ivory
- Muted blush
- Sage green
- Soft taupe
- Charcoal typography
- Minimal visual clutter
- Large, accessible buttons
- Product photography
- Subtle animations
- Clear progress indicators

The primary mobile navigation should contain:

1. Home
2. Scan
3. Add Item
4. Orders
5. Inventory

Additional modules should be accessible through an expandable menu.

Create distinct operating modes:

- Owner Mode
- Inventory Assistant Mode
- Photography Mode
- Listing Mode
- Live Sale Mode
- Fulfillment Mode
- Financial Dashboard Mode

The user should never need to understand database terminology, accounting terminology or complex warehouse procedures to complete ordinary tasks.

Prioritize eliminating clicks and repetitive data entry.

## 4. Inventory database architecture

Create a relational inventory structure that distinguishes between:

### Purchase lots

A purchase lot represents an acquisition transaction containing one or more products.

Fields:

- Lot ID
- Supplier
- Purchase date
- Receipt or invoice
- Merchandise cost
- Shipping cost
- Sales tax
- Discounts
- Total landed cost
- Quantity purchased
- Quantity received
- Purchase payment method
- Notes
- Return eligibility
- Return deadline

### Master products

A master product represents a shared product identity.

Fields:

- Product ID
- Manufacturer UPC
- Brand
- Model or style number
- Product name
- Category
- Subcategory
- Description
- Material
- Original retail price
- Default acquisition cost
- Suggested resale price
- Available variants
- Authenticity documentation

### Product variants

Track:

- Size
- Color
- Pattern
- Material
- Style
- Other relevant attributes

### Individual inventory items

Every physical unit receives its own permanent identifier, regardless of whether it belongs to a group of identical products.

Example: ITM-000001

Fields:

- Unique item ID
- Parent product ID
- Variant ID
- Purchase lot ID
- Allocated landed acquisition cost
- Condition
- Defects
- Measurements
- Actual item photographs
- Date received
- Date processed
- Date listed
- Storage location
- Marketplace listing associations
- Current status
- Sale transaction
- Return history

Never reuse an individual item ID after an item is sold or removed.

Support inventory numbering into the hundreds of thousands.

## 5. Physical inventory labeling

Create an integrated barcode and QR-code labeling system.

Every individual item must have a permanent internal identifier.

Each label should contain:

- Human-readable item ID
- Code 128 barcode or QR code
- Short product name
- Size
- Optional variant
- Optional purchase lot

Do not print acquisition cost on the physical item label.

Do not embed changing storage locations into permanent item identifiers.

Storage locations receive separate labels.

Example storage location:

A-03-02

Where:

- A = shelving unit
- 03 = shelf
- 02 = bin

Allow the user to scan an item and then scan a bin to assign or update its location instantly.

Support:

- Individual label printing
- Bulk label printing
- Preprinted sequential inventory labels
- Location labels
- Garment hangtags
- Reprinting damaged labels
- Batch location assignment
- Print-ready PDF labels
- CSV export for manufacturer label software

Support the following initial hardware:

- Brother QL-800 series label printers
- Brother DK-1209 labels
- Standard 2 × 1-inch thermal labels
- Rollo 4 × 6-inch shipping label printers
- Bluetooth and USB HID barcode scanners
- Smartphone camera scanning

Use documented printer SDKs or supported local print mechanisms where available.

Do not claim direct browser-to-printer integration works until tested. Provide a reliable PDF or CSV printing fallback.

## 6. Rapid inventory intake

Build an exceptionally fast inventory intake workflow.

The normal process should be:

1. Scan a manufacturer barcode, existing inventory label or purchase lot.
2. Select an existing product or create a new one.
3. Photograph the item.
4. Confirm condition and relevant attributes.
5. Generate or associate its unique inventory ID.
6. Scan a storage location.
7. Save and immediately advance to the next item.

Provide two intake modes.

### Single-item mode

Used for individually sourced or unique products.

### Batch mode

Used for dozens or hundreds of similar products.

For example, if 100 identical dresses are purchased:

- Create one master product.
- Enter the purchase cost once.
- Enter quantities by size and color.
- Automatically create 100 unique inventory item records.
- Generate 100 unique physical labels.
- Allow each item's actual condition and photographs to be captured independently.
- Allow bulk assignment to storage locations.

Never require the owner to manually recreate identical master product information for every unit.

## 7. AI-assisted photography and identification

Create a dedicated mobile photography interface.

Allow the owner to scan an inventory label and immediately enter a guided camera workflow for that item.

Provide configurable photography templates:

Apparel:

- Front
- Back
- Brand label
- Size label
- Material label
- Condition or defects
- Measurements

Footwear:

- Front
- Side
- Rear
- Sole
- Size label
- Defects

Handbags:

- Exterior
- Interior
- Hardware
- Brand markings
- Condition
- Authenticity documentation

Automatically associate photos with the scanned inventory item.

Use AI to suggest:

- Brand
- Product type
- Style
- Color
- Pattern
- Visible size
- Material
- Visible condition
- Relevant search keywords
- Potential product identification

Provide confidence indicators and require human confirmation when uncertain.

Preserve original photographs.

Do not fabricate product details, remove defects, misrepresent colors, generate false authenticity documents or create misleading product photographs.

If a marketplace requires photographs of each physical item, provide a rapid workflow for capturing genuine individual photographs. Do not reuse or artificially modify images to circumvent marketplace rules.

Allow accurate shared product information and representative photography only where the marketplace explicitly permits them.

## 8. AI-assisted listing preparation

Generate listing drafts using confirmed inventory information and photographs.

Produce:

- Search-optimized title
- Accurate description
- Brand
- Category
- Size
- Color
- Material
- Condition
- Measurements
- Relevant keywords
- Suggested asking price
- Suggested minimum acceptable price
- Estimated marketplace fees
- Estimated item profit

Provide pricing recommendations only when supported by legitimate comparable-sales data or owner-defined rules.

Clearly distinguish verified information from AI suggestions.

Require owner approval before external publication.

Create a listing preparation queue showing:

- Ready to list
- Missing photographs
- Missing product information
- Missing acquisition cost
- Missing price
- Marketplace eligibility issues

Allow users to copy listing descriptions and download the corresponding photo sets for manual marketplace publishing.

## 9. Marketplace management

Design the application as a centralized inventory source of truth independent of any single marketplace.

Support configurable sales channels, including:

- Whatnot
- eBay
- Poshmark
- Mercari
- Depop
- Facebook Marketplace
- Shopify
- Direct sales
- Consignment
- Historical Vinted transactions

For each marketplace, record:

- Account status
- Commercial selling eligibility
- Supported product categories
- Quantity rules
- Photo requirements
- Listing restrictions
- Fee structure
- API availability
- Available reporting mechanisms
- Cross-listing permissions
- Last policy review date

Use official APIs and authorized integrations only.

Where an integration is unavailable, provide manual workflows, CSV import/export and listing preparation tools.

Do not implement prohibited scraping, unauthorized bots, suspension evasion, misleading listings or mechanisms designed to conceal commercial activity.

Respect account restrictions and marketplace terms.

Do not require marketplace integrations for core inventory functionality.

## 10. Whatnot integration

Prioritize Whatnot as the first fully supported marketplace.

Review the current official Whatnot Seller API documentation and seller account eligibility.

Implement supported functionality for:

- Products
- Product variants
- Individual item SKUs
- Inventory quantities
- Buy It Now listings
- Auctions
- Draft listings
- Live shows
- Orders
- Shipments
- Sales reporting
- Marketplace fees
- Seller payouts

Use official CSV templates as a fallback.

Provide support for:

- One-of-a-kind individual listings
- Multiple quantities of identical products
- Size and color variants
- Bulk listing preparation
- Show inventory assignment
- Live auction numbering
- Show-specific temporary listings where appropriate
- Mapping auction numbers to individual inventory IDs
- Post-show sales reconciliation

Only enable live API synchronization after obtaining authorized credentials and successfully testing the integration.

## 11. Live selling mode

Create a specialized workflow for Whatnot live shows.

Before a show:

- Select inventory
- Create a show queue
- Organize items by presentation order
- Display product descriptions
- Display acquisition cost privately
- Calculate recommended starting bids
- Calculate break-even prices
- Show expected profit
- Print sequential show labels if needed

During a show:

- Display the current item
- Display the next item
- Scan item barcodes
- Associate auction or order numbers
- Record sales
- Flag unsold items
- Track running revenue and estimated profit privately

After a show:

- Import or reconcile official sales data
- Match orders to inventory items
- Return unsold items to available inventory
- Generate packing queues
- Calculate actual show profitability

Build a clean interface suitable for an iPad positioned next to the owner during a live sale.

## 12. Order fulfillment

Create a streamlined pick, pack and ship system.

For each order, display:

- Product photograph
- Item ID
- Storage location
- Order number
- Marketplace
- Shipping deadline
- Packing requirements

Generate picking lists organized by storage location.

Require the user to scan the physical item before completing packing.

Warn if an incorrect item is scanned.

Support multiple items per order.

Where available through authorized integrations, retrieve marketplace-generated shipping labels.

Allow printing of existing 4 × 6-inch shipping labels.

Track:

- Awaiting fulfillment
- Picked
- Packed
- Shipped
- Delivered
- Returned
- Refunded
- Canceled

Prevent accidental double-selling through inventory reservation and availability updates.

Where marketplace synchronization is unavailable, generate an urgent manual delisting task for sold cross-listed inventory.

## 13. Purchase and receipt management

Create an intake system for historical and new purchasing records.

Allow upload of:

- PDF receipts
- Receipt photographs
- Supplier invoices
- Retail order confirmations
- Bank transaction CSVs
- Credit card transaction CSVs
- Marketplace purchase reports

Use OCR and AI to extract:

- Supplier
- Purchase date
- Item descriptions
- Quantities
- Item prices
- Discounts
- Taxes
- Shipping
- Total paid

Allow the owner to verify extracted information.

Detect potential duplicate receipts and transactions.

Allocate landed acquisition costs to individual items using configurable allocation methods.

Distinguish between:

- Verified costs
- Estimated costs
- Unknown costs

Never silently substitute zero for unknown acquisition costs.

Provide a cost reconciliation queue for incomplete historical inventory.

## 14. Financial accounting

Build a simplified resale accounting system focused on actual profitability.

Track:

- Inventory purchases
- Cost of goods sold
- Gross sales
- Discounts
- Returns and refunds
- Marketplace fees
- Payment processing fees
- Seller-paid shipping
- Packaging expenses
- Advertising expenses
- Equipment
- Software subscriptions
- Storage expenses
- Labor
- Other operating expenses
- Owner contributions
- Owner withdrawals
- Marketplace payouts
- Bank reconciliation

Inventory purchases should not automatically be treated as cost of goods sold.

Recognize acquisition cost as cost of goods sold when merchandise is sold, using the applicable accounting methodology reviewed with the business's accountant.

Distinguish:

- Revenue
- Gross profit
- Contribution profit
- Operating profit
- Cash flow
- Inventory value
- Outstanding marketplace receivables

Use decimal or integer-cent monetary arithmetic.

Avoid double-counting marketplace payouts as sales revenue.

Maintain an audit trail for financial changes.

Provide accountant-ready exports.

Label financial statements as management reports unless independently verified by a qualified accountant.

## 15. Owner dashboard

Create a visually compelling dashboard that answers:

- How much inventory do I own?
- How much money have I invested?
- How much have I sold?
- Am I making money?
- What should I work on today?
- What inventory needs to be sold first?
- How much storage space remains?

Display:

- Today's revenue
- Today's profit
- Weekly revenue
- Monthly revenue
- Monthly operating profit
- Available business cash
- Inventory at acquisition cost
- Estimated inventory resale value
- Total inventory units
- Listed inventory units
- Unlisted inventory units
- Sold inventory units
- Average profit per item
- Average days to sell
- Inventory turnover
- Sell-through rate
- Return rate
- Purchases versus sales
- Inventory aging
- Marketplace profitability
- Supplier profitability
- Brand profitability
- Category profitability
- Live show profitability
- Storage utilization
- Unknown acquisition costs
- Unreconciled transactions

Show trends over time.

Make the dashboard encouraging and actionable rather than punitive.

If financial data is incomplete, prominently indicate that profitability is provisional.

Never display false precision.

## 16. Daily command center

Create a personalized daily task queue.

Prioritize tasks such as:

- Orders requiring shipment
- Items waiting for photographs
- Items ready to list
- Unprocessed purchase lots
- Missing acquisition costs
- Inventory requiring relocation
- Products approaching return deadlines
- Aged inventory
- Items suitable for the next live show

Provide a prominent Start Working button.

Allow the owner to choose a session length:

- 15 minutes
- 30 minutes
- 60 minutes
- Custom

Automatically prepare a reasonable work queue based on available tasks.

Track completed tasks and estimated backlog reduction.

Measure efficiency without creating unnecessary pressure or arbitrary productivity goals.

## 17. Historical inventory recovery mode

This is a critical initial feature.

Existing inventory is extensive, disorganized and incompletely documented.

Create a dedicated recovery mode that allows the business to become organized without first entering perfect historical records.

Workflow:

1. Establish shelving and storage locations.
2. Print preassigned inventory labels.
3. Scan and label every physical item.
4. Capture basic identifying information.
5. Photograph when practical.
6. Assign storage location.
7. Match receipts and acquisition costs later.
8. Match existing marketplace listings where possible.
9. Resolve missing information through exception queues.

The initial objective is physical accountability.

Financial reconciliation and full listing preparation can follow.

Provide progress dashboards for:

- Items physically inventoried
- Items with verified acquisition costs
- Items with photographs
- Items with active listings
- Remaining unprocessed inventory
- Unmatched receipts
- Storage capacity used

Allow the owner to work with a temporary inventory assistant using a restricted account.

## 18. Inventory aging and liquidation

Develop intelligent inventory aging management.

Default aging categories:

- 0–30 days
- 31–60 days
- 61–90 days
- 91–180 days
- 181–365 days
- Over 365 days

Recommend configurable actions:

- List
- Update description
- Review price
- Markdown
- Include in a live show
- Bundle
- Sell wholesale
- Return to supplier if eligible
- Donate
- Dispose

Calculate liquidation scenarios using:

- Acquisition cost
- Marketplace fees
- Shipping
- Expected sale price
- Available inventory
- Estimated recovery

Never automatically publish discounts or liquidate merchandise without approval.

## 19. Purchasing and capacity planning

Build optional purchasing planning tools.

Display:

- Existing stock of similar items
- Supplier historical performance
- Historical sell-through
- Average realized profit
- Average time to sell
- Available storage capacity
- Current inventory investment
- Owner-defined purchasing budget
- Estimated capital recovery period

Allow the owner to evaluate a proposed purchase before committing.

Provide warnings when:

- Existing inventory is already substantial.
- Storage capacity is insufficient.
- Expected margins are below target.
- Historical sales velocity is weak.
- Acquisition costs are unknown for similar existing inventory.

Any hard purchasing limits must be configured and approved by the owner.

The system should empower better purchasing decisions, not function as a surveillance or punishment mechanism.

## 20. Physical warehouse management

Create a visual storage map.

Support:

- Rooms
- Zones
- Shelving units
- Shelf levels
- Bins
- Garment racks
- Hanging positions
- Processing stations
- Photography stations
- Fulfillment stations

Allow configurable storage capacities.

Display:

- Location occupancy
- Available capacity
- Missing items
- Inventory without locations
- Items in processing
- Items awaiting shipment

Support location barcode scanning, batch movements and physical inventory audits.

Maintain movement history.

## 21. Users and permissions

Create roles for:

- Owner
- Authorized partner
- Inventory assistant
- Photographer
- Fulfillment assistant
- Accountant

Allow the owner to control access to financial information and business records.

Use least-privilege access.

Maintain an audit log of important actions.

Do not expose the application or its business records publicly.

## 22. Notifications

Create configurable notifications for:

- Shipping deadlines
- Sold inventory listed elsewhere
- Missing inventory
- Unreconciled transactions
- Upcoming return deadlines
- Storage capacity warnings
- Aged inventory
- Low shipping supplies

Avoid excessive notifications.

Provide daily and weekly summaries with owner-configurable preferences.

## 23. Data import and export

Provide:

- Inventory CSV import
- Purchase CSV import
- Sales CSV import
- Whatnot-compatible CSV export
- Barcode label CSV export
- Print-ready label PDFs
- Financial exports
- Inventory audit exports
- Complete business data export
- Image backup and export

Prevent duplicate imports through idempotent transaction identifiers.

Provide import preview, column mapping, error handling and rollback where feasible.

## 24. Development phases

Phase 1 — Essential working application:

- Authentication
- Product and item database
- Unique inventory IDs
- Barcode scanning
- Label printing
- Storage locations
- Mobile photography
- Batch inventory intake
- Historical recovery mode
- Basic dashboard

Phase 2 — Sales and financial management:

- Receipt processing
- Cost allocation
- Marketplace transaction imports
- Sales recording
- Financial dashboard
- Profitability reporting
- Order fulfillment
- Inventory aging

Phase 3 — Marketplace integration:

- Official Whatnot integration
- Whatnot CSV support
- Live selling mode
- Listing preparation
- Order reconciliation
- Supported inventory synchronization

Phase 4 — Advanced optimization:

- AI-assisted product identification
- Comparable sales research
- Purchasing analysis
- Liquidation recommendations
- Advanced dashboards
- Additional authorized marketplace integrations

Do not delay the usability of Phase 1 by prematurely implementing advanced integrations.

## 25. Testing and acceptance criteria

The application must demonstrate:

- Creation of 100 individual inventory records from one batch purchase.
- Generation of 100 distinct printable inventory labels.
- Scanning an item and assigning it to a storage location.
- Capturing and saving individual item photographs.
- Searching inventory by brand, size, color, product and SKU.
- Locating a sold item without searching physical inventory manually.
- Importing a historical receipt.
- Correctly allocating acquisition costs.
- Recording a sale and calculating actual item profit.
- Preventing duplicate inventory IDs.
- Detecting duplicate transaction imports.
- Correctly processing refunds and returns.
- Preventing unauthorized access.
- Properly distinguishing missing costs from zero costs.
- Correctly generating Whatnot CSV exports based on current official specifications.
- Producing accurate financial totals from controlled test datasets.

Test on actual mobile and desktop browser configurations.

Clearly document integrations that require credentials or physical hardware testing.

Do not represent mocked integrations as functional.

## 26. Final deliverables

Deliver:

1. A functioning deployed private web application.
2. Complete source code.
3. Database schema and migrations.
4. Secure authentication configuration.
5. User and administrator documentation.
6. Hardware compatibility documentation.
7. Printer setup instructions.
8. Inventory recovery instructions.
9. Sample label templates.
10. Data import templates.
11. Marketplace integration documentation.
12. Financial calculation documentation.
13. Automated tests.
14. Backup and recovery procedures.
15. Deployment and maintenance instructions.
16. A prioritized list of any remaining limitations.

The final product should be simple enough that the owner can operate it without assistance from a software developer, accountant or warehouse manager for ordinary daily tasks.

Build a working system, not a visual mockup or a collection of nonfunctional dashboard screens.