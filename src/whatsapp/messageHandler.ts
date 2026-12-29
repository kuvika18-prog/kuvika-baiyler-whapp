import { downloadMediaMessage, type WAMessage, type WASocket } from "@whiskeysockets/baileys";
import { enqueueReceipt } from "../queue/receiptQueue.js";
import { sendHumanizedWhatsAppMessage } from "./replyService.js";
import { MAX_RECEIPT_BYTES } from "../filters/documentFilter.js";
import { supabase } from "../config/supabase.js";
import type { ReceiptContext } from "../types/receipt.js";

type UnknownRecord = Record<string, unknown>;
const WRAPPER_KEYS = ["ephemeralMessage","documentWithCaptionMessage","viewOnceMessage","viewOnceMessageV2","viewOnceMessageV2Extension","editedMessage"] as const;
function asRecord(value:unknown):UnknownRecord|null{return value!==null&&typeof value==="object"?value as UnknownRecord:null;}
function unwrapMessage(message:unknown):UnknownRecord|null{
 let current=asRecord(message);
 for(let depth=0;current&&depth<8;depth++){let next:UnknownRecord|null=null;for(const key of WRAPPER_KEYS){const wrapper=asRecord(current[key]);const nested=asRecord(wrapper?.message);if(nested){next=nested;break;}}if(!next)return current;current=next;}
 return current;
}
function getPdfDocument(message:unknown):UnknownRecord|null{
 const unwrapped=unwrapMessage(message);const document=asRecord(unwrapped?.documentMessage);if(!document)return null;
 const mime=typeof document.mimetype==="string"?document.mimetype.toLowerCase():"";
 const name=typeof document.fileName==="string"?document.fileName.toLowerCase():"";
 return mime==="application/pdf"||name.endsWith(".pdf")?document:null;
}
function getSelectedRowId(message: unknown): string | null {
 const unwrapped = unwrapMessage(message);
 const listResponse = asRecord(unwrapped?.listResponseMessage);
 const singleSelectReply = asRecord(listResponse?.singleSelectReply);
 const selected = singleSelectReply?.selectedRowId;
 if (typeof selected === "string" && selected) return selected;
 const buttonResponse = asRecord(unwrapped?.buttonsResponseMessage);
 const buttonId = buttonResponse?.selectedButtonId;
 if (typeof buttonId === "string" && buttonId) return buttonId;
 const interactive = asRecord(unwrapped?.interactiveResponseMessage);
 const nativeFlow = asRecord(interactive?.nativeFlowResponseMessage);
 const params = nativeFlow?.paramsJson;
 if (typeof params === "string") {
  try {
   const parsed = JSON.parse(params) as UnknownRecord;
   const id = parsed.id ?? parsed.row_id ?? parsed.selectedRowId;
   if (typeof id === "string" && id) return id;
  } catch { /* ignore unsupported interactive payloads */ }
 }
 return null;
}
function getImageCaption(message:unknown):string{
 const unwrapped=unwrapMessage(message);const image=asRecord(unwrapped?.imageMessage);
 return typeof image?.caption==="string"?image.caption:"";
}
function getTextBody(message: unknown): string {
 const unwrapped = unwrapMessage(message);
 const conversation = unwrapped?.conversation;
 if (typeof conversation === "string") return conversation.trim();
 const extended = asRecord(unwrapped?.extendedTextMessage);
 return typeof extended?.text === "string" ? extended.text.trim() : "";
}
type PaymentNature = "produto" | "servico" | "outro";
function parsePaymentNature(value: string): PaymentNature | null {
 const normalized = value.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").trim().toLowerCase();
 if (/^(1|produto|produtos|mercadoria|mercadorias|artigo|artigos)$/.test(normalized)) return "produto";
 if (/^(2|servico|servicos|prestacao de servicos)$/.test(normalized)) return "servico";
 if (/^(3|outro|outra|outros|diverso|diversos|adiantamento)$/.test(normalized)) return "outro";
 return null;
}
async function classifyPendingReceipt(companyId: string, remoteJid: string, receiptId: string, nature: PaymentNature): Promise<boolean> {
 const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
 const { data, error } = await supabase.from("receipts")
  .update({ categoria_pagamento: nature, aguardando_classificacao: false })
  .eq("id", receiptId).eq("company_id", companyId).eq("whatsapp_remote_jid", remoteJid)
  .eq("aguardando_classificacao", true).gte("created_at", cutoff)
  .in("status", ["confirmado", "aprovado"]).select("id").maybeSingle();
 if (error) throw error;
 return Boolean(data?.id);
}
function paymentNatureLabel(nature: PaymentNature): string {
 return nature === "produto" ? "Produto" : nature === "servico" ? "Serviço" : "Outro";
}
export async function handleIncomingMessages(empresaId:string,socket:WASocket,messages:WAMessage[],type:string):Promise<void>{
 if(type!=="notify")return;
 for(const message of messages){
  const remoteJid=message.key.remoteJid;const messageId=message.key.id;
  if(!remoteJid||!messageId||message.key.fromMe===true||remoteJid==="status@broadcast"||remoteJid.endsWith("@g.us"))continue;
  const selectedRowId = getSelectedRowId(message.message);
  if (selectedRowId?.startsWith("kuvika:payment-nature:")) {
   const parts = selectedRowId.split(":");
   const receiptId = parts[2] ?? "";
   const nature = parts[3] as PaymentNature;
   try {
    if (!receiptId || !["produto", "servico", "outro"].includes(nature)) throw new Error("A opção seleccionada não é válida.");
    const updated = await classifyPendingReceipt(empresaId, remoteJid, receiptId, nature);
    if (!updated) {
     await sendHumanizedWhatsAppMessage(socket, remoteJid, "O prazo de 15 minutos para classificar este comprovativo terminou ou a classificação já foi registada. Pode pedir ao departamento financeiro para actualizar o registo.");
    } else {
     await sendHumanizedWhatsAppMessage(socket, remoteJid, "Obrigado! Classificado como " + paymentNatureLabel(nature) + " e enviado ao nosso departamento financeiro.");
    }
   } catch (error) {
    console.error("[KUVIKA-WHATSAPP] Falha ao guardar natureza do pagamento", { empresaId, messageId, selectedRowId, error });
    await sendHumanizedWhatsAppMessage(socket, remoteJid, "Não foi possível guardar a classificação. Tente novamente ou contacte o departamento financeiro.");
   }
   continue;
  }
  if (selectedRowId?.startsWith("kuvika:receipt-category:")) {
   const parts = selectedRowId.split(":");
   const receiptId = parts[2] ?? "";
   const categoryId = parts[3] ?? "";
   try {
    if (!receiptId || !categoryId) throw new Error("A escolha de categoria não contém um identificador válido.");
    const { data: category, error: categoryError } = await supabase.from("receipt_categories")
     .select("id,name").eq("id", categoryId).eq("company_id", empresaId).eq("is_active", true).maybeSingle();
    if (categoryError) throw categoryError;
    if (!category) throw new Error("A categoria seleccionada já não está activa nesta empresa.");
    const { data: updated, error: updateError } = await supabase.from("receipts")
     .update({ category_id: category.id })
     .eq("id", receiptId).eq("company_id", empresaId)
     .eq("whatsapp_remote_jid", remoteJid)
     .in("status", ["confirmado","aprovado"])
     .select("id").maybeSingle();
    if (updateError) throw updateError;
    if (!updated) throw new Error("Não foi encontrado um comprovativo confirmado deste número WhatsApp.");
    await sendHumanizedWhatsAppMessage(socket, remoteJid, "Categoria atribuída ao comprovativo " + receiptId.slice(0,8) + ": *" + category.name + "*. O contabilista verá esta classificação no portal.");
   } catch (error) {
    console.error("[KUVIKA-WHATSAPP] Falha ao guardar categoria do comprovativo", { empresaId, messageId, selectedRowId, error });
    await sendHumanizedWhatsAppMessage(socket, remoteJid, "Não foi possível guardar esta categoria. Abra o painel Kuvika e seleccione a categoria directamente no comprovativo.");
   }
   continue;
  }
  const paymentNature = parsePaymentNature(getTextBody(message.message));
  if (paymentNature) {
   try {
    const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data: pending, error: pendingError } = await supabase.from("receipts")
     .select("id").eq("company_id", empresaId).eq("whatsapp_remote_jid", remoteJid)
     .eq("aguardando_classificacao", true).gte("created_at", cutoff)
     .in("status", ["confirmado", "aprovado"])
     .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (pendingError) throw pendingError;
    if (pending?.id) {
     const updated = await classifyPendingReceipt(empresaId, remoteJid, String(pending.id), paymentNature);
     if (updated) await sendHumanizedWhatsAppMessage(socket, remoteJid,
      "Obrigado! Classificado como " + paymentNatureLabel(paymentNature) + " e enviado ao nosso departamento financeiro.");
    }
   } catch (error) {
    console.error("[KUVIKA-WHATSAPP] Falha ao processar classificação por texto", { empresaId, messageId, error });
    await sendHumanizedWhatsAppMessage(socket, remoteJid, "Não foi possível guardar a classificação. Tente novamente ou contacte o departamento financeiro.");
   }
   continue;
  }
  const caption=getImageCaption(message.message);
  if(caption&&/\b(pago|comprovativo|transfer[eê]ncia)\b/i.test(caption)){
   try{
    await socket.readMessages([message.key]);
    await socket.sendPresenceUpdate("composing",remoteJid);
    await new Promise(resolve=>setTimeout(resolve,1500));
    await socket.sendMessage(remoteJid,{text:"Para podermos analisar o pagamento, envia por favor o comprovativo oficial em PDF emitido pela aplicação ou banco."});
   }catch(error){console.error("[KUVIKA-WHATSAPP] Falha ao responder à imagem de pagamento",{empresaId,messageId,error});}
   finally{await socket.sendPresenceUpdate("paused",remoteJid).catch(()=>undefined);}
   continue;
  }
  const document=getPdfDocument(message.message);if(!document)continue;
  const declaredSize=Number(document.fileLength??0);
  if(Number.isFinite(declaredSize)&&declaredSize>MAX_RECEIPT_BYTES){
   console.info("[KUVIKA-FILTER] PDF ignorado pelo tamanho declarado",{empresaId,messageId,declaredSize});
   await sendHumanizedWhatsAppMessage(socket,remoteJid,"O PDF excede o limite de 3 MB. Envie o comprovativo original em PDF dentro desse limite.");continue;
  }
  try{
   await socket.readMessages([message.key]);
   const downloaded=await downloadMediaMessage(message,"buffer",{});
   const buffer=Buffer.isBuffer(downloaded)?downloaded:Buffer.from(downloaded);
   if(buffer.length>MAX_RECEIPT_BYTES){
    await supabase.rpc("kuvika_release_company_validation",{p_company_id:empresaId,p_whatsapp_message_id:messageId});
    console.info("[KUVIKA-FILTER] PDF ignorado após download por exceder 3 MB",{empresaId,messageId,size:buffer.length});
    await sendHumanizedWhatsAppMessage(socket,remoteJid,"O PDF excede o limite de 3 MB. Envie o comprovativo original em PDF dentro desse limite.");continue;
   }
   const context:ReceiptContext={
    empresaId,remoteJid,messageId,pushName:typeof message.pushName==="string"?message.pushName:null,
    fileName:typeof document.fileName==="string"?document.fileName:"comprovativo.pdf",receivedAt:new Date().toISOString(),
   };
   console.info("[KUVIKA-PDF] PDF descarregado e encaminhado para fila",{empresaId,messageId,size:buffer.length});
   void enqueueReceipt(buffer,context,socket).then(async(queued)=>{
    if(!queued)return;
    await sendHumanizedWhatsAppMessage(socket,remoteJid,"Recebemos o teu comprovativo PDF. O documento foi guardado e está em processamento. Esta mensagem ainda não confirma a entrada do pagamento.");
   }).catch(async error=>{
    await supabase.rpc("kuvika_release_company_validation",{p_company_id:empresaId,p_whatsapp_message_id:messageId});
    console.error("[KUVIKA-QUEUE] Falha ao enfileirar PDF",{empresaId,messageId,error});
    await socket.sendMessage(remoteJid,{text:"Não conseguimos guardar o teu comprovativo neste momento. Por favor, tenta enviá-lo novamente mais tarde."}).catch(replyError=>{
     console.error("[KUVIKA-WHATSAPP] Falha ao informar que o comprovativo não foi guardado",{empresaId,messageId,err:replyError});
    });
   });
  }catch(error){
   await supabase.rpc("kuvika_release_company_validation",{p_company_id:empresaId,p_whatsapp_message_id:messageId});
   console.error("[KUVIKA-PDF] Falha ao descarregar PDF WhatsApp",{empresaId,messageId,error});
  }
 }
}
