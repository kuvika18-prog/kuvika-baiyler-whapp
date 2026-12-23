import cors from "cors";
import express from "express";
import helmet from "helmet";
import { whatsappApi } from "./routes/api.js";
import { sessionManager } from "./whatsapp/sessionManager.js";
import { startReceiptWorker, stopReceiptWorker } from "./queue/receiptQueue.js";
import { startEmailReceiptWorker, stopEmailReceiptWorker } from "./queue/emailReceiptWorker.js";

const app = express();
const port = Number(process.env.PORT ?? 8080);

app.disable("x-powered-by");
app.use(helmet());
app.use(cors({
  origin: (origin, callback) => {
    const configured = (process.env.CORS_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!origin || configured.includes(origin)) return callback(null, true);
    return callback(new Error("Origem não autorizada pelo CORS."));
  },
}));
app.use(express.json({ limit: "256kb" }));

app.use("/api", whatsappApi);

app.get("/health", (_request, response) => {
  response.status(200).json({
    status: "ok",
    service: "kuvika-baileys-engine",
    timestamp: new Date().toISOString(),
  });
});

app.get("/", (_request, response) => {
  response.status(200).json({ service: "kuvika-baileys-engine", health: "/health" });
});

app.listen(port, "0.0.0.0", () => {
  console.info(`Kuvika Baileys Engine listening on port ${port}`);
  startReceiptWorker();
  startEmailReceiptWorker();
  void sessionManager.restoreSessions().catch((error: unknown) => {
    console.error("Falha ao restaurar sessões WhatsApp persistidas:", error);
  });
});

async function shutdown(signal: string): Promise<void> {
  console.info(`KUVIKA a encerrar após ${signal}`);
  stopReceiptWorker();
  stopEmailReceiptWorker();
  await sessionManager.shutdown();
  process.exit(0);
}

process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
process.once("SIGINT", () => { void shutdown("SIGINT"); });
