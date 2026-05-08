import { type ChatMessageRole, Prisma } from "@/lib/generated/prisma/client";
import { tryLogAuditEvent } from "@/lib/db/audit";
import { ApiError } from "@/lib/db/errors";
import { prisma } from "@/lib/db/prisma";
import { toJsonSafe } from "@/lib/db/serialization";
import { type ProjectAccessContext } from "@/lib/db/projects";
import type { EngineeringAIResponseEnvelope } from "@/lib/ai/types";

export async function getOrCreateChatSession(
  access: ProjectAccessContext,
  options: { sessionId?: string; titleSeed?: string },
) {
  if (options.sessionId) {
    const session = await prisma.chatSession.findFirst({
      where: {
        id: options.sessionId,
        projectId: access.project.id,
      },
    });

    if (!session) {
      throw new ApiError(404, "Chat session was not found in this project.", "chat_session_not_found");
    }

    return session;
  }

  return prisma.chatSession.create({
    data: {
      projectId: access.project.id,
      userId: access.user.id,
      title: makeChatTitle(options.titleSeed),
      metadataJson: toJsonSafe({ createdBy: "phase_5_chat_endpoint" }),
    },
  });
}

export async function saveChatMessage(input: {
  access: ProjectAccessContext;
  sessionId: string;
  role: ChatMessageRole;
  content: string;
  metadata?: Prisma.InputJsonValue;
}) {
  const message = await prisma.chatMessage.create({
    data: {
      chatSessionId: input.sessionId,
      projectId: input.access.project.id,
      userId: input.role === "ASSISTANT" ? undefined : input.access.user.id,
      role: input.role,
      content: input.content,
      metadataJson: input.metadata ?? {},
    },
  });

  await prisma.chatSession.update({
    where: { id: input.sessionId },
    data: { updatedAt: new Date() },
  });

  return message;
}

export async function persistChatExchange(input: {
  access: ProjectAccessContext;
  sessionId?: string;
  userMessage: string;
  envelope: EngineeringAIResponseEnvelope;
}) {
  const session = await getOrCreateChatSession(input.access, {
    sessionId: input.sessionId,
    titleSeed: input.userMessage,
  });

  const userMessage = await saveChatMessage({
    access: input.access,
    sessionId: session.id,
    role: "USER",
    content: input.userMessage,
    metadata: toJsonSafe({ requestContext: input.envelope.requestContext }),
  });

  const assistantMessage = await saveChatMessage({
    access: input.access,
    sessionId: session.id,
    role: "ASSISTANT",
    content: input.envelope.response.answer,
    metadata: toJsonSafe({
      classification: input.envelope.classification,
      provider: input.envelope.provider,
      response: input.envelope.response,
      implementationStatus: input.envelope.implementationStatus,
      warnings: input.envelope.warnings,
    }),
  });

  await tryLogAuditEvent({
    action: "chat.response_generated",
    entityType: "chat_session",
    entityId: session.id,
    userId: input.access.user.id,
    projectId: input.access.project.id,
    metadata: {
      userMessageId: userMessage.id,
      assistantMessageId: assistantMessage.id,
      classification: input.envelope.classification.category,
    },
  });

  return { session, userMessage, assistantMessage };
}

export async function listRecentChatSessions(projectId: string, limit = 10) {
  return prisma.chatSession.findMany({
    where: { projectId },
    orderBy: { updatedAt: "desc" },
    take: limit,
    include: {
      messages: {
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });
}

function makeChatTitle(seed?: string) {
  const normalized = seed?.replace(/\s+/g, " ").trim();
  if (!normalized) return "Engineering Chat";
  return normalized.length > 72 ? `${normalized.slice(0, 69)}...` : normalized;
}
