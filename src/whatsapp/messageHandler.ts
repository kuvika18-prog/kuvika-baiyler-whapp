import { downloadMediaMessage, type WAMessage, type WASocket } from "@whiskeysockets/baileys";
import { enqueueReceipt } from "../queue/receiptQueue.js";
import { sendHumanizedWhatsAppMessage } from "./replyService.js";
import { MAX_RECEIPT_BYTES } from "../filters/documentFilter.js";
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
function getImageCaption(message:unknown):string{
 const unwrapped=unwrapMessage(message);const image=asRecord(unwrapped?.imageMessage);
 return typeof image?.caption==="string"?image.caption:"";
}
export async function handleIncomingMessages(empresaId:string,socket:WASocket,messages:WAMessage[],type:string):Promise<void>{
 if(type!=="notify")return;
 for(const message of messages){
  const remoteJid=message.key.remoteJid;const messageId=message.key.id;
  if(!remoteJid||!messageId||message.key.fromMe===true||remoteJid==="status@broadcast"||remoteJid.endsWith("@g.us"))continue;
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
   console.info("[KUVIKA-FILTER] PDF ignorado pelo tamanho declarado",{empresaId,messageId,declaredSize});continue;
  }
  try{
   await socket.readMessages([message.key]);
   const downloaded=await downloadMediaMessage(message,"buffer",{});
   const buffer=Buffer.isBuffer(downloaded)?downloaded:Buffer.from(downloaded);
   if(buffer.length>MAX_RECEIPT_BYTES){console.info("[KUVIKA-FILTER] PDF ignorado após download por exceder 3 MB",{empresaId,messageId,size:buffer.length});continue;}
   const context:ReceiptContext={
    empresaId,remoteJid,messageId,pushName:typeof message.pushName==="string"?message.pushName:null,
    fileName:typeof document.fileName==="string"?document.fileName:"comprovativo.pdf",receivedAt:new Date().toISOString(),
   };
   console.info("[KUVIKA-PDF] PDF descarregado e encaminhado para fila",{empresaId,messageId,size:buffer.length});
   void enqueueReceipt(buffer,context,socket).then(async()=>{
    await sendHumanizedWhatsAppMessage(socket,remoteJid,"Recebemos o teu comprovativo PDF. O documento foi guardado e está em processamento. Esta mensagem ainda não confirma a entrada do pagamento.");
   }).catch(async error=>{
    console.error("[KUVIKA-QUEUE] Falha ao enfileirar PDF",{empresaId,messageId,error});
    await socket.sendMessage(remoteJid,{text:"Não conseguimos guardar o teu comprovativo neste momento. Por favor, tenta enviá-lo novamente mais tarde."}).catch(replyError=>{
     console.error("[KUVIKA-WHATSAPP] Falha ao informar que o comprovativo não foi guardado",{empresaId,messageId,err:replyError});
    });
   });
  }catch(error){console.error("[KUVIKA-PDF] Falha ao descarregar PDF WhatsApp",{empresaId,messageId,error});}
 }
}
