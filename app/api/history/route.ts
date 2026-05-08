import { NextRequest, NextResponse } from "next/server";
import { isApiError } from "@/lib/db/errors";
import { getDatabaseConfigurationStatus, prisma } from "@/lib/db/prisma";
import { resolveAccessContextFromRequest } from "@/lib/db/projects";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  try {
    if (!getDatabaseConfigurationStatus().configured) {
      return NextResponse.json({
        status: "phase_5_database_not_configured",
        history: null,
        message: "Configure DATABASE_URL to load project history.",
      });
    }

    const projectId = request.nextUrl.searchParams.get("projectId") || undefined;
    const access = await resolveAccessContextFromRequest(request, {
      projectId,
      permission: "view_project",
    });

    const [calculations, chatSessions, auditLogs] = await Promise.all([
      prisma.calculation.findMany({
        where: { projectId: access.project.id },
        orderBy: { createdAt: "desc" },
        take: 25,
      }),
      prisma.chatSession.findMany({
        where: { projectId: access.project.id },
        orderBy: { updatedAt: "desc" },
        take: 25,
        include: { messages: { orderBy: { createdAt: "desc" }, take: 1 } },
      }),
      prisma.auditLog.findMany({
        where: { projectId: access.project.id },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
    ]);

    return NextResponse.json({
      status: "phase_5_project_history_ready",
      project: { id: access.project.id, name: access.project.name, role: access.membership.role },
      history: { calculations, chatSessions, auditLogs },
    });
  } catch (error) {
    if (isApiError(error)) {
      return NextResponse.json(
        { status: "phase_5_history_error", code: error.code, error: error.message },
        { status: error.statusCode },
      );
    }

    return NextResponse.json(
      {
        status: "phase_5_history_error",
        error: error instanceof Error ? error.message : "Unknown history API error",
      },
      { status: 500 },
    );
  }
}
