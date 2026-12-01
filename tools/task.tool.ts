// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import type { ToolContext } from "@polyant-ai/plugin-sdk";
import { errMsg } from "../lib/error.js";
import { hubspotFetch, getHubSpotApiKeyOrError, resolveContactIdFromPhone, describeAuthFailure } from "../lib/hubspot-fetch.js";
import { HUBSPOT_SECRETS } from "../lib/secrets.js";

const TASK_PROPERTIES = [
  "hs_task_subject",
  "hs_task_body",
  "hs_timestamp",
  "hs_task_status",
  "hs_task_priority",
  "hs_task_type",
];

/** HubSpot stores the task body as HTML; the model reads plain text. */
function htmlToText(html: string): string {
  // Entities are decoded first and tags are stripped until none is left, so a decoded
  // entity can never rebuild a tag in the returned text.
  let text = html
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|li|h[1-6])\b[^>]*>/gi, "\n");
  let previous: string;
  do {
    previous = text;
    text = text.replace(/<[^>]*>/g, "");
  } while (text !== previous);
  return text.replace(/\n{2,}/g, "\n").trim();
}

export default defineTool({
  name: "task",
  description:
    "Read and complete tasks in the HubSpot CRM (action: search | complete).\n" +
    "Use 'search' to answer \"what do I have to do today / this week\" or to see what is pending for a contact: it returns the tasks associated with the contact, sorted by due date ascending.\n" +
    "To identify the contact pass contactId OR phone (E.164, e.g. '+14155550100'): if you only pass phone, the tool resolves the contactId automatically.\n" +
    "By default only open tasks are returned (status 'open' = not completed); pass status 'all' to include completed ones. dueAfter/dueBefore (ISO 8601) bound the due date.\n" +
    "Use 'complete' with taskId to mark a task as done. Call it only when the user says the task is done, never to dismiss or postpone a task.\n" +
    "Do NOT use to create tasks — use hubspot__createTask.\n" +
    "Returns, per task: id, subject, body (plain text), dueDate, status, priority, type.",
  summary: {
    "en-US": "Lists a contact's HubSpot tasks and marks them as done.",
    "it-IT": "Elenca le attività HubSpot di un contatto e le segna come completate.",
  },
  category: "crm",
  requiredSecrets: HUBSPOT_SECRETS,
  inputExamples: [
    {
      label: "Open tasks of a contact due this week",
      input: { action: "search", contactId: "12345", dueAfter: "2026-04-06", dueBefore: "2026-04-12", limit: 10 },
    },
    {
      label: "All tasks of a contact identified by phone",
      input: { action: "search", phone: "+14155550100", status: "all" },
    },
    {
      label: "Mark a task as done",
      input: { action: "complete", taskId: "987654321" },
    },
  ],
  parameters: z.object({
    action: z
      .enum(["search", "complete"])
      .describe("'search' to list a contact's tasks, 'complete' to mark a task as done"),
    contactId: z
      .string()
      .nullable()
      .describe("HubSpot contact ID (search). Alternative: pass 'phone'."),
    phone: z
      .string()
      .nullable()
      .describe("Contact phone in E.164 format (e.g. '+14155550100'). Alternative to contactId for 'search': the tool resolves the contact internally. Ignored when contactId is provided."),
    dueAfter: z
      .string()
      .nullable()
      .describe("Only tasks due on or after this date (ISO 8601, search only)"),
    dueBefore: z
      .string()
      .nullable()
      .describe("Only tasks due on or before this date (ISO 8601, search only)"),
    status: z
      .enum(["open", "all"])
      .nullable()
      .describe("'open' (default) excludes completed tasks; 'all' includes them (search only)"),
    limit: z
      .number()
      .nullable()
      .describe("Maximum number of results (default 10, max 50, search only)"),
    taskId: z
      .string()
      .nullable()
      .describe("Task ID to mark as done (required for complete)"),
  }),
  execute: async (
    params: {
      action: "search" | "complete";
      contactId: string | null;
      phone: string | null;
      dueAfter: string | null;
      dueBefore: string | null;
      status: "open" | "all" | null;
      limit: number | null;
      taskId: string | null;
    },
    ctx: ToolContext,
  ) => {
    const apiKeyResult = getHubSpotApiKeyOrError(ctx);
    if (typeof apiKeyResult !== "string") return apiKeyResult;
    const apiKey = apiKeyResult;

    if (params.action === "complete") return completeTask(ctx, apiKey, params.taskId);
    return searchTasks(ctx, apiKey, params);
  },
});

async function searchTasks(
  ctx: ToolContext,
  apiKey: string,
  params: {
    contactId: string | null;
    phone: string | null;
    dueAfter: string | null;
    dueBefore: string | null;
    status: "open" | "all" | null;
    limit: number | null;
  },
) {
  if (!params.contactId && !params.phone) {
    return { error: "contactId or phone is required for action 'search'." };
  }

  const bounds: Array<{ operator: "GTE" | "LTE"; value: string }> = [];
  for (const [operator, raw] of [["GTE", params.dueAfter], ["LTE", params.dueBefore]] as const) {
    if (!raw) continue;
    const date = new Date(raw);
    if (isNaN(date.getTime())) {
      return { error: "Invalid date format. Use ISO 8601 (e.g. 2026-03-20 or 2026-03-20T10:00:00)." };
    }
    bounds.push({ operator, value: date.toISOString() });
  }

  try {
    let contactId = params.contactId;
    if (!contactId && params.phone) {
      // A failed lookup (401/403 included) is an error of its own, not "not found".
      try {
        contactId = await resolveContactIdFromPhone(apiKey, params.phone);
      } catch (err) {
        return { error: errMsg(err) };
      }
      if (!contactId) {
        return { error: `No contact found in HubSpot with phone "${params.phone}".` };
      }
    }

    const filters: Array<{ propertyName: string; operator: string; value: string }> = [
      { propertyName: "associations.contact", operator: "EQ", value: contactId! },
    ];
    if ((params.status ?? "open") === "open") {
      filters.push({ propertyName: "hs_task_status", operator: "NEQ", value: "COMPLETED" });
    }
    for (const bound of bounds) {
      filters.push({ propertyName: "hs_timestamp", operator: bound.operator, value: bound.value });
    }

    const response = await hubspotFetch("https://api.hubapi.com/crm/v3/objects/tasks/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        filterGroups: [{ filters }],
        properties: TASK_PROPERTIES,
        sorts: [{ propertyName: "hs_timestamp", direction: "ASCENDING" }],
        limit: Math.min(Math.max(params.limit ?? 10, 1), 50),
      }),
    });

    if (!response.ok) {
      const doing = "searching tasks";
      return {
        error:
          describeAuthFailure(response.status, doing, "crm.objects.contacts.read") ??
          `HubSpot API error (${response.status}) while ${doing}: ${(await response.text()).slice(0, 200)}`,
      };
    }

    const data = (await response.json()) as {
      total?: number;
      results: Array<{ id: string; properties: Record<string, string | null> }>;
    };

    const tasks = data.results.map((task) => ({
      id: task.id,
      subject: task.properties.hs_task_subject ?? null,
      body: task.properties.hs_task_body ? htmlToText(task.properties.hs_task_body) : null,
      dueDate: task.properties.hs_timestamp ?? null,
      status: task.properties.hs_task_status ?? null,
      priority: task.properties.hs_task_priority ?? null,
      type: task.properties.hs_task_type ?? null,
    }));

    ctx.audit.log({
      action: "crm.searchTasks",
      details: { contactId, resultCount: data.total ?? tasks.length },
      success: true,
    });

    return { found: data.total ?? tasks.length, tasks };
  } catch (err) {
    ctx.audit.log({
      action: "crm.searchTasks",
      details: { ...(params.contactId ? { contactId: params.contactId } : {}) },
      success: false,
      error: errMsg(err),
    });
    return { error: `HubSpot task search failed: ${errMsg(err)}` };
  }
}

async function completeTask(ctx: ToolContext, apiKey: string, taskId: string | null) {
  if (!taskId) {
    return { error: "taskId is required for action 'complete'." };
  }

  try {
    const response = await hubspotFetch(
      `https://api.hubapi.com/crm/v3/objects/tasks/${encodeURIComponent(taskId)}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ properties: { hs_task_status: "COMPLETED" } }),
      },
    );

    if (!response.ok) {
      const doing = "completing the task";
      return {
        error:
          describeAuthFailure(response.status, doing, "crm.objects.contacts.write") ??
          `Task update failed (${response.status}): ${(await response.text()).slice(0, 200)}`,
      };
    }

    const task = (await response.json()) as {
      id: string;
      properties: Record<string, string | null>;
    };

    ctx.audit.log({
      action: "crm.completeTask",
      details: { taskId: task.id },
      success: true,
    });

    return {
      success: true,
      task: { id: task.id, status: task.properties.hs_task_status ?? "COMPLETED" },
      message: "Task marked as completed.",
    };
  } catch (err) {
    ctx.audit.log({
      action: "crm.completeTask",
      details: { taskId },
      success: false,
      error: errMsg(err),
    });
    return { error: `Task update failed: ${errMsg(err)}` };
  }
}
