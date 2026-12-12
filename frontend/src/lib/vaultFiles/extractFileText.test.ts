import { describe, expect, test } from "bun:test";
import { strToU8, zipSync, zlibSync } from "fflate";
import {
  extractFileText,
  MAX_EXTRACTED_CHARS,
  MAX_VAULT_FILE_BYTES,
  VaultFileSizeError,
  type VaultFileInput,
} from "./extractFileText";

function makeInput(name: string, bytes: Uint8Array | string, type?: string): VaultFileInput {
  const buf = typeof bytes === "string" ? strToU8(bytes) : bytes;
  return {
    name,
    type,
    size: buf.byteLength,
    arrayBuffer: async () => buf.slice().buffer,
    text: async () => (typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)),
  };
}

function makeSyntheticPdf(streamContent: string, flate = false): Uint8Array {
  const bodyBytes = strToU8(streamContent);
  const encoded = flate ? zlibSync(bodyBytes) : bodyBytes;
  let encodedLatin = "";
  for (let i = 0; i < encoded.length; i++) encodedLatin += String.fromCharCode(encoded[i]!);
  const filter = flate ? " /Filter /FlateDecode" : "";
  const pdfStr =
    `%PDF-1.4\n1 0 obj\n<< /Length ${encoded.length}${filter} >>\nstream\n${encodedLatin}\nendstream\nendobj\n%%EOF`;
  const out = new Uint8Array(pdfStr.length);
  for (let i = 0; i < pdfStr.length; i++) out[i] = pdfStr.charCodeAt(i) & 0xff;
  return out;
}

describe("extractFileText", () => {
  test("extracts UTF-8 text from markdown and csv files", async () => {
    const md = await extractFileText(makeInput("Board-Notes.md", "# Q3 Strategy\n\nFocus on enterprise.", "text/markdown"));
    expect(md.extractionStatus).toBe("extracted");
    expect(md.extractedText).toBe("# Q3 Strategy\n\nFocus on enterprise.");
    expect(md.excerpt).toBe("# Q3 Strategy Focus on enterprise.");
    expect(md.truncated).toBe(false);

    const csv = await extractFileText(makeInput("runway.csv", "Month,Cash\nJan,120000\n"));
    expect(csv.extractionStatus).toBe("extracted");
    expect(csv.extractedText).toContain("Jan,120000");
  });

  test("extracts Markdown tables from XLSX workbook and shared strings", async () => {
    const zip = zipSync({
      "xl/workbook.xml": strToU8(`<workbook><sheets><sheet name="Pricing"/></sheets></workbook>`),
      "xl/sharedStrings.xml": strToU8(
        `<sst><si><t>Plan</t></si><si><t>Price</t></si><si><t>Pro</t></si><si><t>Team &amp; Org</t></si></sst>`,
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        `<worksheet><sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
          <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>29</v></c></row>
          <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>99</v></c></row>
        </sheetData></worksheet>`,
      ),
    });

    const result = await extractFileText(makeInput("Q3_Pricing.xlsx", zip));
    expect(result.extractionStatus).toBe("extracted");
    expect(result.extractedText).toContain("## Pricing");
    expect(result.extractedText).toContain("| Plan | Price |");
    expect(result.extractedText).toContain("| Pro | 29 |");
    expect(result.extractedText).toContain("| Team & Org | 99 |");
  });

  test("extracts paragraphs from DOCX word/document.xml", async () => {
    const zip = zipSync({
      "word/document.xml": strToU8(
        `<w:document><w:body>
          <w:p><w:r><w:t>Annual Bloodwork Summary</w:t></w:r></w:p>
          <w:p><w:r><w:t>Vitamin D: </w:t></w:r><w:r><w:t>48 ng/mL</w:t></w:r></w:p>
        </w:body></w:document>`,
      ),
    });
    const result = await extractFileText(makeInput("Annual_Report.docx", zip));
    expect(result.extractionStatus).toBe("extracted");
    expect(result.extractedText).toBe("Annual Bloodwork Summary\n\nVitamin D: 48 ng/mL");
  });

  test("extracts uncompressed and FlateDecode PDF streams and falls back on scanned PDFs", async () => {
    const plainPdf = makeSyntheticPdf("BT /F1 12 Tf 72 720 Td (Hello TinyCloud Vault) Tj ET");
    const resPlain = await extractFileText(makeInput("memo.pdf", plainPdf, "application/pdf"));
    expect(resPlain.extractionStatus).toBe("extracted");
    expect(resPlain.extractedText).toContain("Hello TinyCloud Vault");

    const flatePdf = makeSyntheticPdf(
      "BT /F1 12 Tf [(Q3 ) -250 (Runway) 0 ( Plan)] TJ ET",
      true,
    );
    const resFlate = await extractFileText(makeInput("runway.pdf", flatePdf, "application/pdf"));
    expect(resFlate.extractionStatus).toBe("extracted");
    expect(resFlate.extractedText).toContain("Q3 Runway Plan");

    const scanned = await extractFileText(
      makeInput("scanned.pdf", strToU8("%PDF-1.4\n1 0 obj\n<< /Subtype /Image >>\nendobj\n%%EOF"), "application/pdf"),
    );
    expect(scanned.extractionStatus).toBe("metadata_only");
    expect(scanned.extractedText).toBe("");
  });

  test("caps extracted text length and rejects oversized files", async () => {
    const huge = "a".repeat(MAX_EXTRACTED_CHARS + 500);
    const capped = await extractFileText(makeInput("huge.txt", huge));
    expect(capped.truncated).toBe(true);
    expect(capped.extractedText.length).toBe(MAX_EXTRACTED_CHARS);
    expect(capped.excerpt.endsWith("…")).toBe(true);

    await expect(
      extractFileText({
        name: "too-big.txt",
        size: MAX_VAULT_FILE_BYTES + 1,
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
    ).rejects.toBeInstanceOf(VaultFileSizeError);
  });
});
