import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "./client";
import { conversations, devices, utterances } from "./schema";
import { hashDeviceId } from "@/lib/security/device-hash";
import type {
  Conversation,
  ConversationDetail,
  ConversationMode,
  ConversationSummary,
  Utterance,
  UtteranceLanguage,
} from "@/types/conversation";

export async function findDeviceRowId(
  db: Database,
  rawDeviceId: string,
): Promise<string | null> {
  const deviceHash = hashDeviceId(rawDeviceId);
  const existing = await db.query.devices.findFirst({
    where: eq(devices.deviceHash, deviceHash),
  });
  return existing?.id ?? null;
}

export async function getOrCreateDevice(
  db: Database,
  rawDeviceId: string,
  now: number,
): Promise<string> {
  const [device] = await db
    .insert(devices)
    .values({
      id: randomUUID(),
      deviceHash: hashDeviceId(rawDeviceId),
      createdAt: now,
      lastSeenAt: now,
    })
    .onConflictDoUpdate({ target: devices.deviceHash, set: { lastSeenAt: now } })
    .returning({ id: devices.id });
  return device.id;
}

export interface CreateConversationInput {
  deviceRowId: string;
  mode: ConversationMode;
  startedAt: number;
  now: number;
}

export async function createConversation(
  db: Database,
  input: CreateConversationInput,
): Promise<Conversation> {
  const id = randomUUID();
  const conversation: Conversation = {
    id,
    deviceId: input.deviceRowId,
    mode: input.mode,
    startedAt: input.startedAt,
    endedAt: null,
    createdAt: input.now,
  };

  await db.insert(conversations).values(conversation);
  return conversation;
}

export async function endConversation(
  db: Database,
  conversationId: string,
  deviceRowId: string,
  endedAt: number,
): Promise<boolean> {
  const result = await db
    .update(conversations)
    .set({ endedAt })
    .where(and(eq(conversations.id, conversationId), eq(conversations.deviceId, deviceRowId)))
    .returning({ id: conversations.id });

  return result.length > 0;
}

export interface CreateUtteranceInput {
  conversationId: string;
  deviceRowId: string;
  sourceLanguage: UtteranceLanguage;
  targetLanguage: UtteranceLanguage;
  sourceText: string;
  translatedText: string;
  startedOffsetMs: number;
  endedOffsetMs: number;
  now: number;
}

export async function createUtterance(
  db: Database,
  input: CreateUtteranceInput,
): Promise<Utterance | null> {
  const owns = await db.query.conversations.findFirst({
    where: and(
      eq(conversations.id, input.conversationId),
      eq(conversations.deviceId, input.deviceRowId),
    ),
  });

  if (!owns) {
    return null;
  }

  const id = randomUUID();
  const utterance: Utterance = {
    id,
    conversationId: input.conversationId,
    sourceLanguage: input.sourceLanguage,
    targetLanguage: input.targetLanguage,
    sourceText: input.sourceText,
    translatedText: input.translatedText,
    startedOffsetMs: input.startedOffsetMs,
    endedOffsetMs: input.endedOffsetMs,
    createdAt: input.now,
  };

  await db.insert(utterances).values(utterance);
  return utterance;
}

export async function listConversations(
  db: Database,
  deviceRowId: string,
): Promise<ConversationSummary[]> {
  const firstUtterance = (column: "source_text" | "translated_text") =>
    sql<string | null>`(
      select u.${sql.identifier(column)} from utterances u
      where u.conversation_id = conversations.id
      order by u.created_at limit 1
    )`;

  return db
    .select({
      id: conversations.id,
      deviceId: conversations.deviceId,
      mode: conversations.mode,
      startedAt: conversations.startedAt,
      endedAt: conversations.endedAt,
      createdAt: conversations.createdAt,
      utteranceCount: sql<number>`(
        select count(*) from utterances u where u.conversation_id = conversations.id
      )`,
      firstSourceText: firstUtterance("source_text"),
      firstTranslatedText: firstUtterance("translated_text"),
    })
    .from(conversations)
    .where(eq(conversations.deviceId, deviceRowId))
    .orderBy(desc(conversations.startedAt));
}

export async function getConversation(
  db: Database,
  conversationId: string,
  deviceRowId: string,
): Promise<ConversationDetail | null> {
  const conversation = await db.query.conversations.findFirst({
    where: and(eq(conversations.id, conversationId), eq(conversations.deviceId, deviceRowId)),
  });

  if (!conversation) {
    return null;
  }

  const conversationUtterances = await db.query.utterances.findMany({
    where: eq(utterances.conversationId, conversationId),
    orderBy: (row, { asc }) => [asc(row.createdAt)],
  });

  return { ...conversation, utterances: conversationUtterances };
}

export async function deleteConversation(
  db: Database,
  conversationId: string,
  deviceRowId: string,
): Promise<boolean> {
  const owns = await db.query.conversations.findFirst({
    where: and(eq(conversations.id, conversationId), eq(conversations.deviceId, deviceRowId)),
  });

  if (!owns) {
    return false;
  }

  await db.batch([
    db.delete(utterances).where(eq(utterances.conversationId, conversationId)),
    db.delete(conversations).where(eq(conversations.id, conversationId)),
  ]);
  return true;
}

export async function deleteAllConversationsForDevice(
  db: Database,
  deviceRowId: string,
): Promise<number> {
  const ownConversationIds = db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.deviceId, deviceRowId));

  const [, deleted] = await db.batch([
    db.delete(utterances).where(inArray(utterances.conversationId, ownConversationIds)),
    db
      .delete(conversations)
      .where(eq(conversations.deviceId, deviceRowId))
      .returning({ id: conversations.id }),
  ]);
  return deleted.length;
}
