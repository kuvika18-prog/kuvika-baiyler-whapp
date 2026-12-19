import type { Signal, SignalResult } from "./types.js";

const FORBIDDEN_EDITORS = [
  "Canva", "Photoshop", "CorelDRAW", "GIMP", "Figma", "PicsArt", "Pixellab",
  "Snapseed", "InShot", "iLovePDF", "Smallpdf", "Sejda", "PDFescape", "Foxit",
  "PDFelement", "Nitro", "WPS", "CamScanner", "Acrobat Pro", "ReportLab", "FPDF",
  "PyPDF", "PyMuPDF", "PDFKit", "Puppeteer", "wkhtmltopdf", "WeasyPrint",
  "TCPDF", "DOMPDF", "Microsoft Word", "Microsoft Excel", "LibreOffice",
  "Google Docs", "Apple Pages",
];

export const structureSignal: Signal = {
  id: "pdf_structure",
  async run(ctx): Promise<SignalResult> {
    const metadataText = [ctx.metadata.producer, ctx.metadata.creator, ctx.metadata.author]
      .filter(Boolean).join(" ");
    const metadataLower = metadataText.toLocaleLowerCase();
    const officialMarker = /\b(?:EMIS|BAI|BFA)\b/i.test(ctx.text);
    const sameDates = Boolean(ctx.metadata.creationDate && ctx.metadata.modificationDate &&
      ctx.metadata.creationDate.getTime() === ctx.metadata.modificationDate.getTime());
    const trustedIText = /\bitext\b/i.test(metadataLower) && officialMarker && sameDates;

    const editor = FORBIDDEN_EDITORS.find((name) => metadataLower.includes(name.toLowerCase()));
    if (editor && !(trustedIText && /itext/i.test(editor))) {
      return {
        id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
        evidencia: `Metadados PDF identificam ferramenta de edição/geração não autorizada: ${editor}.`,
        categoria: "estrutura",
      };
    }

    if (ctx.text.trim().length < 20) {
      return {
        id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
        evidencia: "Texto seleccionável insuficiente (menos de 20 caracteres); documento possivelmente rasterizado.",
        categoria: "estrutura",
      };
    }

    const raw = ctx.buffer.toString("latin1");
    const eofCount = raw.match(/%%EOF/g)?.length ?? 0;
    const xrefCount = raw.match(/startxref\b/g)?.length ?? 0;
    const modDelta = ctx.metadata.creationDate && ctx.metadata.modificationDate
      ? ctx.metadata.modificationDate.getTime() - ctx.metadata.creationDate.getTime()
      : 0;

    if (modDelta > 60_000 && !trustedIText) {
      return {
        id: this.id, passou: false, peso: 0.75, scoreRisco: 0.65,
        evidencia: "A data de modificação é posterior à data de criação do PDF.",
        categoria: "estrutura",
      };
    }

    if (eofCount > 1 && !ctx.assinaturaIntegra) {
      return {
        id: this.id, passou: false, peso: 0.85, scoreRisco: 0.72,
        evidencia: `Foram encontrados ${eofCount} marcadores %%EOF sem assinatura digital íntegra.`,
        categoria: "estrutura",
      };
    }

    if (xrefCount > 1 && eofCount <= 1) {
      return {
        id: this.id, passou: false, peso: 0.35, scoreRisco: 0.25,
        evidencia: `Estrutura contém ${xrefCount} marcadores startxref; requer validação contextual.`,
        categoria: "estrutura",
      };
    }

    if (!metadataText.trim()) {
      return {
        id: this.id, passou: false, peso: 0.25, scoreRisco: 0.25,
        evidencia: "Metadados de emissão ausentes; não constituem prova isolada de adulteração.",
        categoria: "estrutura",
      };
    }

    return {
      id: this.id, passou: true, peso: 0.8, scoreRisco: 0,
      evidencia: trustedIText
        ? "Perfil iText aceite: marcador EMIS/BAI/BFA e CreationDate igual a ModDate."
        : "Metadados e marcadores estruturais sem anomalia bloqueante.",
      categoria: "estrutura",
    };
  },
};
