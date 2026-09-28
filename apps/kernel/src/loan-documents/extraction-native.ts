import {
  getDocument,
  OPS,
  PasswordException,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  boundExtractionResult,
  LOAN_EXTRACTION_LIMITS,
  LoanDocumentExtractionError,
  validateExtractionInput,
  type LoanDocumentExtractionInput,
  type LoanDocumentExtractionResult,
  type LoanDocumentExtractor,
} from "./extraction-types.js";

export interface NativePdfInspection {
  readonly result: LoanDocumentExtractionResult;
  readonly requiresOcr: boolean;
}

export class NativePdfLoanDocumentExtractor implements LoanDocumentExtractor {
  readonly provider = "native-pdf";
  readonly version = "pdfjs-6.3.289/native-v2-raster-area";

  async extract(
    input: LoanDocumentExtractionInput,
  ): Promise<LoanDocumentExtractionResult> {
    const inspection = await this.inspect(input);
    if (inspection.requiresOcr)
      throw new LoanDocumentExtractionError("EXTRACTION_OCR_REQUIRED");
    return boundExtractionResult(inspection.result);
  }

  async inspect(
    input: LoanDocumentExtractionInput,
  ): Promise<NativePdfInspection> {
    validateExtractionInput(input);
    if (input.mimeType !== "application/pdf")
      throw new LoanDocumentExtractionError("EXTRACTION_OCR_REQUIRED");
    const task = getDocument({
      data: Uint8Array.from(input.bytes),
      disableAutoFetch: true,
      disableFontFace: true,
      disableRange: true,
      disableStream: true,
      enableXfa: false,
      isImageDecoderSupported: false,
      isOffscreenCanvasSupported: false,
      maxImageSize: 16_000_000,
      stopAtErrors: true,
      useSystemFonts: false,
      useWasm: false,
      useWorkerFetch: false,
      verbosity: 0,
    });
    let document: PDFDocumentProxy | undefined;
    let encrypted = false;
    let timedOut = false;
    task.onPassword = () => {
      encrypted = true;
      void task.destroy().catch(() => {});
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      void task.destroy().catch(() => {});
    }, 15_000);
    timeout.unref();
    try {
      document = await task.promise;
      if (
        document.numPages < 1 ||
        document.numPages > LOAN_EXTRACTION_LIMITS.pages
      )
        throw new LoanDocumentExtractionError("EXTRACTION_PAGE_LIMIT");
      const pages: Array<{
        pageNumber: number;
        text: string;
        confidence: null;
      }> = [];
      const fields: Array<{
        label: string;
        value: string;
        pageNumber: number;
        confidence: null;
      }> = [];
      let characters = 0;
      let requiresOcr = false;
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
        const page = await document.getPage(pageNumber);
        try {
          const content = await page.getTextContent({
            disableNormalization: false,
            includeMarkedContent: false,
          });
          let text = "";
          for (const item of content.items) {
            if (!("str" in item) || typeof item.str !== "string") continue;
            if (
              characters + text.length + item.str.length + 2 >
              LOAN_EXTRACTION_LIMITS.characters
            )
              throw new LoanDocumentExtractionError("EXTRACTION_TEXT_LIMIT");
            if (text && !/\s$/u.test(text)) text += " ";
            text += item.str + (item.hasEOL ? "\n" : " ");
          }
          text = text
            .replace(/[\t ]+/gu, " ")
            .replace(/ *\n */gu, "\n")
            .trim();
          characters += text.length;
          // Do not silently drop scanned/empty pages from an otherwise readable PDF.
          if (
            (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 20 ||
            (text.match(/\uFFFD/gu)?.length ?? 0) > text.length / 50
          )
            requiresOcr = true;
          pages.push({ pageNumber, text, confidence: null });
          // A searchable header/footer does not mean the scanned body was read.
          // Inspect drawing coverage; a small logo alone keeps the native path.
          if (hasSubstantialRaster(await page.getOperatorList(), page.view))
            requiresOcr = true;
          for (const line of text.split("\n")) {
            const match = /^([^:：]{2,120})[:：]\s*(\S.{0,1999})$/u.exec(line);
            if (!match) continue;
            const label = match[1]?.trim();
            const value = match[2]?.trim();
            if (label && value)
              fields.push({ label, value, pageNumber, confidence: null });
            if (fields.length > LOAN_EXTRACTION_LIMITS.fields)
              throw new LoanDocumentExtractionError("EXTRACTION_FIELD_LIMIT");
          }
        } finally {
          page.cleanup();
        }
      }
      if (timedOut)
        throw new LoanDocumentExtractionError("EXTRACTION_TIMEOUT", true);
      const result = {
        provider: this.provider,
        providerVersion: this.version,
        pages,
        fields,
        warnings: [],
      };
      if (!requiresOcr) boundExtractionResult(result);
      return { result, requiresOcr };
    } catch (error) {
      if (timedOut)
        throw new LoanDocumentExtractionError("EXTRACTION_TIMEOUT", true);
      if (encrypted || error instanceof PasswordException)
        throw new LoanDocumentExtractionError("EXTRACTION_PDF_ENCRYPTED");
      if (error instanceof LoanDocumentExtractionError) throw error;
      throw new LoanDocumentExtractionError("EXTRACTION_PDF_INVALID");
    } finally {
      clearTimeout(timeout);
      try {
        await document?.cleanup();
        if (!task.destroyed) await task.destroy();
      } catch {
        /* Keep parser diagnostics private. */
      }
    }
  }
}

function hasSubstantialRaster(
  operators: Awaited<ReturnType<PDFPageProxy["getOperatorList"]>>,
  view: number[],
): boolean {
  const pageArea = Math.abs(
    ((view[2] ?? 0) - (view[0] ?? 0)) * ((view[3] ?? 0) - (view[1] ?? 0)),
  );
  if (!pageArea || operators.fnArray.length > 100_000) return true;
  // The determinant is the area of the transformed image's unit square.
  let transform = [1, 0, 0, 1];
  const stack: number[][] = [];
  let rasterArea = 0;
  let complexGroup = 0;
  const apply = (matrix: unknown) => {
    if (
      !Array.isArray(matrix) ||
      matrix.length < 4 ||
      !matrix
        .slice(0, 4)
        .every((n) => typeof n === "number" && Number.isFinite(n))
    )
      return;
    const [a = 1, b = 0, c = 0, d = 1] = transform;
    const [e, f, g, h] = matrix as number[];
    transform = [
      a * e! + c * f!,
      b * e! + d * f!,
      a * g! + c * h!,
      b * g! + d * h!,
    ];
  };
  for (let index = 0; index < operators.fnArray.length; index++) {
    const op = operators.fnArray[index];
    const args: unknown = operators.argsArray[index];
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) {
      stack.push([...transform]);
      if (op === OPS.paintFormXObjectBegin && Array.isArray(args))
        apply(args[0]);
    } else if (op === OPS.restore || op === OPS.paintFormXObjectEnd)
      transform = stack.pop() ?? [1, 0, 0, 1];
    else if (op === OPS.transform) apply(args);
    else if (op === OPS.beginGroup) complexGroup++;
    else if (op === OPS.endGroup) complexGroup--;
    else if (
      [
        OPS.paintImageXObject,
        OPS.paintInlineImageXObject,
        OPS.paintImageMaskXObject,
        OPS.paintSolidColorImageMask,
      ].includes(op ?? -1)
    ) {
      if (complexGroup > 0) return true;
      rasterArea += Math.abs(
        (transform[0] ?? 0) * (transform[3] ?? 0) -
          (transform[1] ?? 0) * (transform[2] ?? 0),
      );
      if (rasterArea >= pageArea * 0.2) return true;
    } else if (
      [
        OPS.paintImageXObjectRepeat,
        OPS.paintImageMaskXObjectRepeat,
        OPS.paintInlineImageXObjectGroup,
        OPS.paintImageMaskXObjectGroup,
      ].includes(op ?? -1)
    )
      return true;
  }
  return false;
}
