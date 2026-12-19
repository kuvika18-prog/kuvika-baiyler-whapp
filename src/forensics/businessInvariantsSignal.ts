import { isValidIban, normalizeAngolaPhone, normalizeIban } from "../parsers/angolaBankParser.js";
import type { Signal, SignalResult } from "./types.js";

function amountFromLabel(text: string, label: string): number | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`(?:${escaped})\\s*[:\\-]?\\s*([\d. ]+(?:,\d{1,2})?)\\s*(?:Kz|AKZ|AOA)?`, "i"));
  if (!match?.[1]) return null;
  const value = Number(match[1].replace(/\s/g, "").replace(/\.(?=\d{3}(?:\D|$))/g, "").replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

export const businessInvariantsSignal: Signal = {
  id: "angola_business_invariants",
  async run(ctx): Promise<SignalResult> {
    const { parsed, text, empresaId, supabase } = ctx;

    if (/\b(AGENDADO|PENDENTE DE AUTORIZA(?:Ç|C)[ÃA]O|RASCUNHO|SIMULA(?:Ç|C)[ÃA]O)\b/i.test(text)) {
      return { id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
        evidencia: "O comprovativo contém indicação de agendamento, pendência, rascunho ou simulação.",
        categoria: "negocio" };
    }

    if (parsed.transactionAt) {
      const transactionTime = new Date(parsed.transactionAt).getTime();
      if (Number.isFinite(transactionTime) && transactionTime > Date.now() + 5 * 60_000) {
        return { id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
          evidencia: "A data da operação está no futuro.", categoria: "negocio" };
      }
    }

    // IBAN has priority over the printed channel label. Some BAI/BFA receipts
    // say Multicaixa Express while carrying a bank IBAN.
    if (parsed.destinationIban) {
      const iban = normalizeIban(parsed.destinationIban);
      if (!isValidIban(iban)) {
        return { id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
          evidencia: "O IBAN de destino não passou a validação ISO 13616 / Módulo 97.", categoria: "negocio" };
      }
      const { data, error } = await supabase.from("bank_accounts")
        .select("iban").eq("company_id", empresaId).eq("account_type", "iban").eq("is_active", true); // all active IBANs for this company; no primary-account filter
      if (error) throw new Error(`Falha ao consultar IBANs da empresa: ${error.message}`);
      const accounts = (data ?? []).map((row) => normalizeIban(String(row.iban ?? ""))).filter(Boolean);
      // Older settings records may contain only the 21-digit Angolan BBAN
      // (without the AO country/check digits). Compare that exact BBAN only
      // after the extracted full IBAN has passed ISO 13616 validation above.
      const angolaBban = iban.startsWith("AO") && /^AO\d{2}\d{21}$/.test(iban) ? iban.slice(4) : null;
      if (accounts.length === 0) {
        return { id: this.id, passou: true, peso: 0.9, scoreRisco: 0,
          evidencia: "IBAN válido; a empresa ainda não configurou IBANs de destino no painel.",
          categoria: "negocio" };
      }
      const accountMatches = accounts.some((accountIban) =>
        accountIban === iban || (angolaBban !== null && accountIban === angolaBban && /^\d{21}$/.test(accountIban))
      );
      if (!accountMatches) {
        return { id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
          evidencia: "IBAN beneficiário não corresponde a nenhuma conta activa da empresa.", categoria: "negocio" };
      }
    } else if (parsed.paymentMethod === "multicaixa_express") {
      const phone = parsed.destinationPhone ? normalizeAngolaPhone(parsed.destinationPhone) : null;
      const { data, error } = await supabase.from("bank_accounts")
        .select("phone_number").eq("company_id", empresaId)
        .eq("account_type", "multicaixa_phone").eq("is_active", true); // all active Express numbers; no primary-account filter
      if (error) throw new Error(`Falha ao consultar telefones Express da empresa: ${error.message}`);
      const phones = (data ?? []).map((row) => normalizeAngolaPhone(String(row.phone_number ?? "")))
        .filter((value): value is string => value !== null);
      if (phones.length === 0) {
        return { id: this.id, passou: true, peso: 0.9, scoreRisco: 0,
          evidencia: "Telefone beneficiário não confrontado: a empresa ainda não configurou conta Express no painel.",
          categoria: "negocio" };
      }
      if (!phone || !phones.includes(phone)) {
        return { id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
          evidencia: "Telefone do destinatário Multicaixa Express ausente ou diferente dos números activos da empresa.",
          categoria: "negocio" };
      }
    } else {
      return { id: this.id, passou: false, peso: 0.65, scoreRisco: 0.5,
        evidencia: "Não foi identificado IBAN nem destino Multicaixa Express verificável.",
        categoria: "negocio" };
    }

    const principal = amountFromLabel(text, "Montante");
    const commission = amountFromLabel(text, "Comissão") ?? 0;
    const tax = amountFromLabel(text, "Imposto") ?? 0;
    const total = amountFromLabel(text, "Total");
    if (principal !== null && total !== null) {
      const expected = principal + commission + tax;
      if (Math.abs(expected - total) > 0.01) {
        return { id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
          evidencia: `Inconsistência matemática: montante + comissão + imposto (${expected.toFixed(2)}) difere do total (${total.toFixed(2)}).`,
          categoria: "negocio" };
      }
    }

    const { data: profile, error: profileError } = await supabase.from("bank_profiles")
      .select("producer_esperado, regex_transacao, prefixo_iban")
      .eq("bank_code", parsed.bankCode === "MCX" ? "MULTICAIXA_EXPRESS" : parsed.bankCode).eq("ativo", true).maybeSingle();
    if (profileError) throw new Error(`Falha ao consultar perfil bancário: ${profileError.message}`);
    if (profile?.prefixo_iban && parsed.destinationIban &&
        !normalizeIban(parsed.destinationIban).startsWith(String(profile.prefixo_iban).replace(/\s/g, "").toUpperCase())) {
      return { id: this.id, passou: false, peso: 0.7, scoreRisco: 0.6,
        evidencia: "O prefixo do IBAN não corresponde ao perfil bancário identificado.",
        categoria: "negocio" };
    }
    if (profile?.regex_transacao && parsed.reference) {
      try {
        if (!new RegExp(String(profile.regex_transacao), "i").test(parsed.reference)) {
          return { id: this.id, passou: false, peso: 0.35, scoreRisco: 0.35,
            evidencia: "A referência extraída não corresponde ao padrão esperado para este banco.",
            categoria: "negocio" };
        }
      } catch {
        return { id: this.id, passou: false, peso: 0.2, scoreRisco: 0.2,
          evidencia: "O padrão de referência configurado para o banco é inválido; requer revisão técnica.",
          categoria: "negocio" };
      }
    }
    if (profile?.producer_esperado && ctx.metadata.producer &&
        !String(ctx.metadata.producer).toLowerCase().includes(String(profile.producer_esperado).toLowerCase())) {
      return { id: this.id, passou: false, peso: 0.35, scoreRisco: 0.3,
        evidencia: "O Producer do PDF difere do produtor esperado no perfil do banco.",
        categoria: "negocio" };
    }

    return { id: this.id, passou: true, peso: 0.9, scoreRisco: 0,
      evidencia: parsed.destinationIban
        ? "IBAN validado e destino confrontado com as contas activas da empresa."
        : "Telefone beneficiário Multicaixa Express confrontado com as contas activas da empresa.",
      categoria: "negocio" };
  },
};
