import { requireUser } from "@/lib/auth";
import { Card, LinkButton, Notice, PageHeader, SectionTitle } from "@/components/ui";

export const metadata = { title: "Printer setup" };

function Steps({ title, steps }: { title: string; steps: string[] }) {
  return (
    <div>
      <h3 className="mb-1 font-medium">{title}</h3>
      <ol className="list-decimal space-y-1 pl-5 text-charcoal-soft">{steps.map((s) => <li key={s}>{s}</li>)}</ol>
    </div>
  );
}

export default async function LabelHelpPage() {
  await requireUser();
  return (
    <div>
      <PageHeader title="Printer setup" back="/labels" subtitle="How to pick the right paper size so labels come out the right size." />
      <Notice tone="amber" title="What works today">
        Labels are made as a PDF that you print from your device&rsquo;s normal print screen, or as a CSV you load into the printer maker&rsquo;s label software.
        The app does not connect to a Brother or Rollo printer directly, and none of this has been tried on your actual printer yet. Menu names below can differ a little between driver versions.
      </Notice>

      <SectionTitle>Every printer: three rules</SectionTitle>
      <Card>
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>Paper size in the print screen must match the label size you picked in the app.</li>
          <li>Scale 100% (also called &ldquo;Actual size&rdquo;). Turn off &ldquo;Fit to page&rdquo; and &ldquo;Scale to fit&rdquo;.</li>
          <li>Print one test label first and scan it before printing a batch.</li>
        </ol>
        <LinkButton href="/labels" variant="secondary" className="mt-4 w-full">Go to the test label</LinkButton>
      </Card>

      <SectionTitle>Brother QL-800 series with DK-1209 labels</SectionTitle>
      <Card className="space-y-4">
        <p className="text-charcoal-soft">In the app choose &ldquo;Brother small label (DK-1209)&rdquo;. The paper is 62 mm wide and 29 mm tall.</p>
        <Steps title="Mac" steps={[
          "Install the Brother QL printer driver from Brother's support site and add the printer in System Settings, Printers & Scanners.",
          "On a QL-800, make sure the Editor Lite light on the printer is off (hold the button until it goes out). With it on, the computer can't print to it.",
          "Open the label PDF, choose File, Print, and pick the Brother printer.",
          "Paper Size: choose 62mm x 29mm (the DK-1209 size). Scale: 100%.",
          "Print.",
        ]} />
        <Steps title="Windows" steps={[
          "Install the Brother QL printer driver from Brother's support site.",
          "On a QL-800, make sure the Editor Lite light is off.",
          "Open the label PDF and choose Print, then the Brother printer.",
          "Open Printer Properties (or Preferences) and set Paper Size to 62mm x 29mm.",
          "Back in the print screen choose Actual size (100%), then Print.",
        ]} />
        <Steps title="iPhone or iPad" steps={[
          "The QL-800 connects by USB only (Brother's specification lists no other connection), so it can't print from an iPhone or iPad. Print from a Mac or Windows computer.",
          "Brother says the wireless models (QL-810W, QL-820NWB) print from Apple devices over Wi-Fi with AirPrint or Brother's iPrint&Label app. The printer and the phone must be on the same Wi-Fi network.",
          "To try it: open the label PDF, tap Share, then Print, choose the printer, and check the preview shows one label per page at 62 x 29 mm. Whether AirPrint keeps this small page size exactly has not been checked on a real printer. Print the test label first.",
          "If the size comes out wrong from the phone, print label runs from a computer instead. Preprinted rolls are printed in big runs anyway, so this costs little.",
        ]} />
        <Steps title="Using Brother P-touch Editor instead (CSV)" steps={[
          "In the app, download the spreadsheet (CSV) for your items.",
          "In P-touch Editor, start a DK-1209 label, then File, Database, Connect, and choose the CSV.",
          "Drag item_number onto the label as text and barcode_value as a barcode (Code 128 or QR). Add name and size if you like.",
          "Print all records.",
        ]} />
      </Card>

      <SectionTitle>2 x 1 inch thermal label printers</SectionTitle>
      <Card className="space-y-4">
        <p className="text-charcoal-soft">In the app choose &ldquo;2 x 1 inch thermal label&rdquo;.</p>
        <Steps title="Mac" steps={[
          "Install the printer maker's driver and add the printer.",
          "In the print screen open Paper Size. If there is no 2 x 1 inch choice, pick Manage Custom Sizes and add one: width 2 in, height 1 in, all margins 0.",
          "Scale 100%, then Print.",
        ]} />
        <Steps title="Windows" steps={[
          "Install the printer maker's driver.",
          "In Printer Properties or Preferences, set the label (stock) size to 2.00 x 1.00 inches. Some drivers call this Page Setup or Stocks.",
          "Print the PDF at Actual size.",
        ]} />
        <Steps title="iPhone or iPad" steps={[
          "This only works if the printer supports AirPrint, or through the maker's own app. Many small thermal printers don't.",
          "If yours does: Share, Print, choose the printer, and check the paper shows 2 x 1 in.",
        ]} />
      </Card>

      <SectionTitle>Rollo and other 4 x 6 inch printers</SectionTitle>
      <Card className="space-y-4">
        <p className="text-charcoal-soft">In the app choose &ldquo;Rollo 4 x 6 inch&rdquo;. Item labels print twelve to a sheet (2 x 1 inch each) for cutting apart, and shelf and bin labels print three large ones to a sheet.</p>
        <Steps title="Mac" steps={[
          "Install the Rollo driver and add the printer.",
          "In the print screen, Paper Size: 4 x 6 in (shown as 100 x 150 mm on some systems). Scale 100%.",
          "Print.",
        ]} />
        <Steps title="Windows" steps={[
          "Install the Rollo driver.",
          "In Printing Preferences set the paper size to 4 x 6 in (100 x 150 mm).",
          "Print the PDF at Actual size.",
        ]} />
        <Steps title="iPhone or iPad" steps={[
          "Rollo says its Wireless printer (model X1040) is AirPrint certified: Share, Print, choose the Rollo, paper 4 x 6 in. The phone and the printer must be on the same Wi-Fi.",
          "Rollo's own help says PDF labels print reliably from an iPhone or iPad but pictures (PNG, JPG, screenshots) do not. So for a shipping label, use the order's \"Print as 4 x 6\" link: the app turns a picture label into a one page 4 x 6 PDF first.",
          "The USB Rollo (model X1038) needs a Mac or Windows computer. Rollo says it does not print from a phone or tablet.",
        ]} />
      </Card>

      <SectionTitle>Any regular printer</SectionTitle>
      <Card className="space-y-2">
        <p className="text-charcoal-soft">Choose &ldquo;Letter sheet, 30 labels&rdquo; and load a sheet of 1 x 2&#8541; inch address labels (Avery 5160 layout). Paper size US Letter, scale 100%. If the print drifts off the labels toward the bottom of the page, scaling is on somewhere: look for &ldquo;Fit&rdquo; and switch it to &ldquo;Actual size&rdquo;.</p>
      </Card>

      <SectionTitle>Scanners</SectionTitle>
      <Card className="space-y-2 text-charcoal-soft">
        <p>Bluetooth and USB barcode scanners work like a keyboard: pair or plug in, tap the scan box in the app, and scan. The scanner should send Enter after each code (most do out of the box).</p>
        <p>Your phone&rsquo;s camera works too: tap the camera button next to any scan box and allow the camera when asked.</p>
        <p>If a scanner won&rsquo;t read the bars, print with the square (QR) code style, or check the scanner&rsquo;s manual to make sure Code 128 is turned on.</p>
        <p>With an iPhone or iPad, the scanner must be in its keyboard mode (often called HID or Basic mode). A scanner that only reads bars cannot read the square (QR) style: pick one that reads both if you plan to use square codes.</p>
      </Card>
    </div>
  );
}
