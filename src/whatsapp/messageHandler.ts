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
export async function handleIncomingMessages(empresaId:string,socket:WASocket,messages:WAMessage[],type:string):Promise<void>{
 if(type!=="notify")return;
 for(const message of messages){
  const remoteJid=message.key.remoteJid;const messageId=message.key.id;
  if(!remoteJid||!messageId||message.key.fromMe===true||remoteJid==="status@broadcast"||remoteJid.endsWith("@g.us"))continue;
  const selectedRowId = getSelectedRowId(message.message);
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
