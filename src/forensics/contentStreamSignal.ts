import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { Signal, SignalResult } from "./types.js";

export const contentStreamSignal: Signal = {
  id: "pdf_content_stream",
  async run(ctx): Promise<SignalResult> {
    const loadingTask = getDocument({
      data: new Uint8Array(ctx.buffer),
      useSystemFonts: true,
      stopAtErrors: false,
    });
    let invisibleText = false;
    let fontAnomaly = false;
    let pageCount = 0;

    try {
      const pdf = await loadingTask.promise;
      pageCount = pdf.numPages;
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        const page = await pdf.getPage(pageNumber);
        const [operatorList, textContent] = await Promise.all([
          page.getOperatorList(),
          page.getTextContent(),
        ]);

        let renderingMode = 0;
        for (let index = 0; index < operatorList.fnArray.length; index += 1) {
          const fn = operatorList.fnArray[index];
          const args = operatorList.argsArray[index] as unknown[] | undefined;
          if (fn === OPS.setTextRenderingMode && typeof args?.[0] === "number") {
            renderingMode = args[0];
          }
          if ((fn === OPS.showText || fn === OPS.showSpacedText ||
              fn === OPS.nextLineShowText || fn === OPS.nextLineSetSpacingShowText) &&
              renderingMode === 3) {
            invisibleText = true;
          }
        }

        const moneyFamilies = textContent.items.flatMap((item) => {
          if (!("str" in item) || typeof item.str !== "string" ||
              !/\\d[\\d. ]*,\\d{2}/.test(item.str) ||
              !("fontName" in item) || typeof item.fontName !== "string") return [];

          // Resolve PDF.js' internal font id to its descriptor when possible.
          // Style suffixes are removed so Regular/Bold/Italic remain one family.
          let rawName = item.fontName;
          try {
            const descriptor = page.commonObjs.get(item.fontName) as {
              name?: string; fallbackName?: string; loadedName?: string;
            };
            rawName = descriptor.name ?? descriptor.fallbackName ??
              descriptor.loadedName ?? rawName;
          } catch {
            // Keep the PDF.js font id as a conservative fallback.
          }
          const family = rawName
            .replace(/^[A-Z]{6}\\+/, "")
            .replace(/[-,_ ]?(bold|black|heavy|regular|medium|light|italic|oblique|semibold|demi|book|roman)$/i, "")
            .replace(/[^a-z0-9]/gi, "")
            .toLowerCase();
          return family ? [family] : [];
        });
        if (new Set(moneyFamilies).size > 2) {
          fontAnomaly = true;
        }
        page.cleanup();
      }
      await loadingTask.destroy();
    } catch (error) {
      await loadingTask.destroy().catch(() => undefined);
      return {
        id: this.id, passou: false, peso: 0.65, scoreRisco: 0.55,
        evidencia: `Não foi possível analisar os operadores/fontes do PDF: ${error instanceof Error ? error.message : "erro desconhecido"}.`,
        categoria: "layout",
      };
    }

    if (invisibleText) {
      return {
        id: this.id, passou: false, peso: 0.85, scoreRisco: 0.8,
        evidencia: "Foi detectado texto desenhado com modo de renderização invisível (Tr 3).",
        categoria: "layout",
      };
    }
    if (fontAnomaly) {
      return {
        id: this.id, passou: false, peso: 0.45, scoreRisco: 0.4,
        evidencia: "Os valores monetários usam mais do que uma fonte na mesma página; requer revisão visual.",
        categoria: "layout",
      };
    }
    return {
      id: this.id, passou: true, peso: 0.45, scoreRisco: 0,
      evidencia: `Operadores e fontes inspeccionados em ${pageCount} página(s), sem anomalia detectada.`,
      categoria: "layout",
    };
  },
};
