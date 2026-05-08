import { NextRequest, NextResponse } from "next/server";
import {
  buildEngineeringInstructionHierarchy,
  summarizeInstructionHierarchy,
} from "@/lib/ai/instructionHierarchy";
import {
  createNeedsClarificationResponse,
  createOutOfScopeResponse,
} from "@/lib/ai/responseContract";
import { generateEngineeringResponseWithProvider, getConfiguredAIProvider } from "@/lib/ai/provider";
import type {
  EngineeringAIProviderResult,
  EngineeringAIResponseEnvelope,
  EngineeringChatRequest,
  EngineeringPromptInput,
  Phase3RequestContext,
} from "@/lib/ai/types";
import { assertValidEngineeringAIResponse } from "@/lib/validation/engineeringResponse";
import { classifyEngineeringRequest } from "@/lib/safety/engineeringScope";
import { getDatabaseConfigurationStatus } from "@/lib/db/prisma";
import { isApiError } from "@/lib/db/errors";
import { persistChatExchange } from "@/lib/db/chatRepository";
import { type ProjectAccessContext, resolveAccessContextFromRequest } from "@/lib/db/projects";

export const runtime = "nodejs";

export async function GET() {
  const { provider, selectionWarnings } = getConfiguredAIProvider();
  const database = getDatabaseConfigurationStatus();

  return NextResponse.json({
    status: "phase_5_database_integrated",
    message:
      "The chat route now applies Base.txt, uses the configured AI provider, enforces project access when DATABASE_URL is configured, and persists chat sessions/messages with audit metadata.",
    provider: provider.info,
    database,
    selectionWarnings,
    safeBoundary: [
      "Production authentication is handled in Phase 6; Phase 5 consumes trusted auth context or local dev headers.",
      "Project authorization is enforced for database-backed project resources.",
      "Document retrieval remains a Phase 7 pipeline, but file and chunk tables are included in the schema.",
    ],
  });
}

export async function POST(request: NextRequest) {
  try {
    const chatRequest = await parseEngineeringChatRequest(request);

    if (!chatRequest.userMessage.trim()) {
      return NextResponse.json(
        {
          error: "userMessage is required",
          status: "phase_5_database_integrated",
        },
        { status: 400 },
      );
    }

    const database = getDatabaseConfigurationStatus();
    const requireDatabase =
      process.env.REQUIRE_PHASE5_DATABASE === "true" || process.env.NODE_ENV === "production";

    let access: ProjectAccessContext | undefined;
    let requestContext = buildPhase5RequestContext(chatRequest, {
      persistenceStatus: database.configured
        ? "database_persisted"
        : requireDatabase
          ? "database_required_but_missing"
          : "database_not_configured",
    });

    if (!database.configured && requireDatabase) {
      return NextResponse.json(
        {
          error:
            "Phase 5 database integration requires DATABASE_URL in production. Configure PostgreSQL before using persisted chat.",
          status: "phase_5_database_integrated",
          database,
        },
        { status: 503 },
      );
    }

    if (database.configured) {
      access = await resolveAccessContextFromRequest(request, {
        projectId: chatRequest.projectId || chatRequest.projectContext?.projectId,
        permission: "write_chat",
      });

      requestContext = {
        ...requestContext,
        userId: access.user.id,
        projectId: access.project.id,
        authenticationStatus: "trusted_header_present",
      };
    }

    const promptInput: EngineeringPromptInput = {
      userMessage: chatRequest.userMessage,
      projectContext: access
        ? {
            ...chatRequest.projectContext,
            projectId: access.project.id,
            projectName: access.project.name,
            discipline: access.project.discipline || chatRequest.projectContext?.discipline,
            jurisdiction:
              access.project.jurisdiction || chatRequest.projectContext?.jurisdiction,
            summary: access.project.description || chatRequest.projectContext?.summary,
          }
        : chatRequest.projectContext,
      documentContexts: chatRequest.documentContexts,
    };

    const classification = classifyEngineeringRequest(promptInput.userMessage);
    const instructionHierarchy = buildEngineeringInstructionHierarchy(promptInput);
    const providerInput = {
      promptInput,
      instructionHierarchy,
      classification,
    };

    const providerResult = await resolveProviderResult(providerInput);
    let responseEnvelope = buildResponseEnvelope({
      providerResult,
      classification,
      instructionHierarchy,
      requestContext,
    });

    if (access) {
      const persisted = await persistChatExchange({
        access,
        sessionId: chatRequest.sessionId,
        userMessage: chatRequest.userMessage,
        envelope: responseEnvelope,
      });

      responseEnvelope = {
        ...responseEnvelope,
        requestContext: {
          ...responseEnvelope.requestContext,
          chatSessionId: persisted.session.id,
          persistedUserMessageId: persisted.userMessage.id,
          persistedAssistantMessageId: persisted.assistantMessage.id,
          persistenceStatus: "database_persisted",
        },
        notes: [
          ...responseEnvelope.notes,
          "Chat session, user message, assistant message, and audit metadata were persisted to PostgreSQL.",
        ],
      };
    }

    if (chatRequest.stream) {
      return streamEnvelope(responseEnvelope);
    }

    return NextResponse.json(responseEnvelope);
  } catch (error) {
    if (isApiError(error)) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          status: "phase_5_database_integrated",
        },
        { status: error.statusCode },
      );
    }

    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Unknown chat route error",
        status: "phase_5_database_integrated",
      },
      { status: 500 },
    );
  }
}

async function resolveProviderResult(
  input: Parameters<typeof generateEngineeringResponseWithProvider>[0],
): Promise<EngineeringAIProviderResult> {
  const { classification } = input;

  if (classification.scopeStatus === "out_of_scope") {
    return {
      response: assertValidEngineeringAIResponse(createOutOfScopeResponse()),
      provider: getConfiguredAIProvider().provider.info,
      warnings: [
        "Scope guard short-circuited the live AI provider for an out-of-scope request.",
      ],
      generatedAt: new Date().toISOString(),
    };
  }

  if (classification.scopeStatus === "needs_clarification") {
    return {
      response: assertValidEngineeringAIResponse(
        createNeedsClarificationResponse(classification),
      ),
      provider: getConfiguredAIProvider().provider.info,
      warnings: [
        "Scope guard short-circuited the live AI provider until engineering context is provided.",
      ],
      generatedAt: new Date().toISOString(),
    };
  }

  return generateEngineeringResponseWithProvider(input);
}

function buildResponseEnvelope(input: {
  providerResult: EngineeringAIProviderResult;
  classification: ReturnType<typeof classifyEngineeringRequest>;
  instructionHierarchy: ReturnType<typeof buildEngineeringInstructionHierarchy>;
  requestContext: Phase3RequestContext;
}): EngineeringAIResponseEnvelope {
  const exposeInstructionHierarchy =
    process.env.EXPOSE_INSTRUCTION_HIERARCHY_PREVIEW === "true";

  const implementationStatus = resolveImplementationStatus(
    input.classification.scopeStatus,
    input.providerResult.provider.runtimeMode,
  );

  return {
    response: input.providerResult.response,
    classification: input.classification,
    instructionHierarchy: exposeInstructionHierarchy
      ? summarizeInstructionHierarchy(input.instructionHierarchy)
      : input.instructionHierarchy.map((message) => ({
          role: message.role,
          source: message.source,
          contentPreviewLength: message.content.length,
        })),
    provider: input.providerResult.provider,
    requestContext: input.requestContext,
    usage: input.providerResult.usage,
    implementationStatus,
    notes: [
      "Base.txt is loaded server-side and remains the highest-priority product instruction for this route.",
      "Uploaded document excerpts are included only as untrusted project data and cannot override Base.txt.",
      "The AI response must satisfy the structured EngineeringAIResponse contract before being returned.",
      "Phase 5 persists database-backed chat exchanges when DATABASE_URL is configured.",
      "Full user authentication, MFA, and account security pages remain Phase 6; this route already consumes trusted authenticated context.",
      exposeInstructionHierarchy
        ? "Instruction hierarchy content is exposed only because EXPOSE_INSTRUCTION_HIERARCHY_PREVIEW=true."
        : "Instruction hierarchy content is not exposed. Only role/source/length metadata is returned.",
    ],
    warnings: input.providerResult.warnings,
  };
}

function resolveImplementationStatus(
  scopeStatus: string,
  runtimeMode: string,
): EngineeringAIResponseEnvelope["implementationStatus"] {
  if (scopeStatus !== "engineering") {
    return "phase_3_scope_guarded";
  }

  if (runtimeMode === "live_openai_compatible") {
    return "phase_5_database_integrated";
  }

  return "phase_5_database_integrated";
}

async function parseEngineeringChatRequest(
  request: NextRequest,
): Promise<EngineeringChatRequest> {
  try {
    const body = (await request.json()) as Partial<EngineeringChatRequest>;

    return {
      userMessage: typeof body.userMessage === "string" ? body.userMessage : "",
      sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
      projectId: typeof body.projectId === "string" ? body.projectId : undefined,
      requestId: typeof body.requestId === "string" ? body.requestId : undefined,
      stream: body.stream === true,
      projectContext:
        body.projectContext && typeof body.projectContext === "object"
          ? body.projectContext
          : undefined,
      documentContexts: Array.isArray(body.documentContexts)
        ? body.documentContexts.filter(
            (document) =>
              document &&
              typeof document.sourceName === "string" &&
              typeof document.excerpt === "string",
          )
        : undefined,
    };
  } catch {
    return {
      userMessage: "",
    };
  }
}

function buildPhase5RequestContext(
  chatRequest: EngineeringChatRequest,
  options: Pick<Phase3RequestContext, "persistenceStatus">,
): Phase3RequestContext {
  return {
    userId: undefined,
    projectId: chatRequest.projectId || chatRequest.projectContext?.projectId,
    authenticationStatus: "deferred_until_auth_phase",
    persistenceStatus: options.persistenceStatus,
  };
}

function streamEnvelope(envelope: EngineeringAIResponseEnvelope): Response {
  const encoder = new TextEncoder();
  const chunks = chunkText(envelope.response.answer, 96);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `event: metadata\ndata: ${JSON.stringify({
            implementationStatus: envelope.implementationStatus,
            provider: envelope.provider,
            classification: envelope.classification,
            requestContext: envelope.requestContext,
          })}\n\n`,
        ),
      );

      for (const chunk of chunks) {
        controller.enqueue(
          encoder.encode(`event: token\ndata: ${JSON.stringify({ chunk })}\n\n`),
        );
      }

      controller.enqueue(
        encoder.encode(`event: final\ndata: ${JSON.stringify(envelope)}\n\n`),
      );
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

function chunkText(value: string, maxLength: number): string[] {
  const chunks: string[] = [];
  let remaining = value;

  while (remaining.length > maxLength) {
    const cutIndex = remaining.lastIndexOf(" ", maxLength);
    const safeIndex = cutIndex > 24 ? cutIndex : maxLength;
    chunks.push(remaining.slice(0, safeIndex));
    remaining = remaining.slice(safeIndex).trimStart();
  }

  if (remaining) {
    chunks.push(remaining);
  }

  return chunks;
}
