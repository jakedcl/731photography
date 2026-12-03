import { timingSafeEqual } from "crypto";

import { handleProdigiStatusEmails } from "@/lib/prodigiNotify";
import type { ProdigiCallbackEvent } from "@/lib/prodigi";

export const runtime = "nodejs";

function authorize(
  request: Request,
): { authorized: true } | { authorized: false; status: number } {
  const secret = process.env.PRODIGI_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error(
      "PRODIGI_WEBHOOK_SECRET is not set; rejecting Prodigi webhook request.",
    );
    return { authorized: false, status: 503 };
  }

  const token = new URL(request.url).searchParams.get("token") ?? "";
  const tokenBuf = Buffer.from(token);
  const secretBuf = Buffer.from(secret);
  if (
    tokenBuf.length !== secretBuf.length ||
    !timingSafeEqual(tokenBuf, secretBuf)
  ) {
    return { authorized: false, status: 401 };
  }

  return { authorized: true };
}

export async function POST(request: Request) {
  const auth = authorize(request);
  if (!auth.authorized) {
    return Response.json({ error: "Unauthorized." }, { status: auth.status });
  }

  let event: ProdigiCallbackEvent;
  try {
    event = (await request.json()) as ProdigiCallbackEvent;
  } catch {
    return Response.json({ error: "Invalid JSON." }, { status: 400 });
  }

  if (!event || typeof event !== "object") {
    return Response.json({ error: "Invalid payload." }, { status: 400 });
  }

  try {
    const result = await handleProdigiStatusEmails(event);
    return Response.json({ received: true, ...result });
  } catch (err) {
    console.error("Prodigi webhook handler failed:", err);
    // Still 200 so Prodigi doesn’t hammer retries for email failures
    return Response.json({ received: true, error: "handler_failed" });
  }
}