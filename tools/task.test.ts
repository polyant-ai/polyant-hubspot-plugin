// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import hubspotTaskTool from "./task.tool.js";

import { buildTool, createMockAudit } from "../lib/test-utils.js";

function createMockResponse(
  body: string,
  opts?: { status?: number; headers?: Record<string, string> },
) {
  const headers = new Headers(opts?.headers ?? { "content-type": "application/json" });
  return {
    ok: (opts?.status ?? 200) < 400,
    status: opts?.status ?? 200,
    statusText: opts?.status && opts.status >= 400 ? "Error" : "OK",
    text: vi.fn().mockResolvedValue(body),
    json: vi.fn().mockResolvedValue(JSON.parse(body)),
    headers,
  } as unknown as Response;
}

const ctxWithKey = {
  instanceId: "test",
  secrets: { hubspot_api_key: "test-api-key" },
  audit: createMockAudit(),
} as any;

const ctxWithoutKey = {
  instanceId: "test",
  secrets: {},
  audit: createMockAudit(),
} as any;

const toolCtx = { toolCallId: "tc-1", messages: [] } as any;

const baseParams = {
  action: "search" as "search" | "complete",
  contactId: null,
  phone: null,
  dueAfter: null,
  dueBefore: null,
  status: null,
  limit: null,
  taskId: null,
};

const SEARCH_URL = "https://api.hubapi.com/crm/v3/objects/tasks/search";

describe("hubspotTask", () => {
  const def = hubspotTaskTool;

  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("is registered with correct metadata", () => {
    expect(def.name).toBe("task");
    expect(def.category).toBe("crm");
    expect(def.requiredSecrets).toEqual([expect.objectContaining({ key: "hubspot_api_key", type: "text", sensitive: true })]);
  });

  it("returns error when API key is missing", async () => {
    const tool = buildTool(def, ctxWithoutKey) as any;
    const result = await tool.execute({ ...baseParams, contactId: "1" }, toolCtx);
    expect(result).toEqual({ error: "HubSpot API key not configured. Set the key in the instance settings." });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  describe("action: search", () => {
    it("searches open tasks of a contact by default, sorted by due date ascending", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockResolvedValueOnce(
        createMockResponse(
          JSON.stringify({
            total: 2,
            results: [
              {
                id: "t1",
                properties: {
                  hs_task_subject: "Call back",
                  hs_task_body: "Line one<br>Line &amp; two<p>Para</p>",
                  hs_timestamp: "2026-04-10T09:00:00Z",
                  hs_task_status: "NOT_STARTED",
                  hs_task_priority: "HIGH",
                  hs_task_type: "CALL",
                },
              },
              { id: "t2", properties: { hs_task_subject: "Send quote", hs_timestamp: "2026-04-11T09:00:00Z", hs_task_status: "WAITING" } },
            ],
          }),
        ),
      );

      const result = await tool.execute({ ...baseParams, contactId: "c-1" }, toolCtx);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe(SEARCH_URL);
      expect(opts.method).toBe("POST");
      expect(opts.headers.Authorization).toBe("Bearer test-api-key");
      const body = JSON.parse(opts.body);
      expect(body.filterGroups).toEqual([
        {
          filters: [
            { propertyName: "associations.contact", operator: "EQ", value: "c-1" },
            { propertyName: "hs_task_status", operator: "NEQ", value: "COMPLETED" },
          ],
        },
      ]);
      expect(body.sorts).toEqual([{ propertyName: "hs_timestamp", direction: "ASCENDING" }]);
      expect(body.limit).toBe(10);
      expect(body.properties).toContain("hs_task_subject");

      expect(result.found).toBe(2);
      expect(result.tasks[0]).toEqual({
        id: "t1",
        subject: "Call back",
        body: "Line one\nLine & two\nPara",
        dueDate: "2026-04-10T09:00:00Z",
        status: "NOT_STARTED",
        priority: "HIGH",
        type: "CALL",
      });
      expect(result.tasks[1].body).toBeNull();
    });

    it("builds due date filters, drops the status filter for 'all' and caps the limit", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockResolvedValueOnce(createMockResponse(JSON.stringify({ total: 0, results: [] })));

      const result = await tool.execute(
        { ...baseParams, contactId: "c-1", dueAfter: "2026-04-06", dueBefore: "2026-04-12T18:00:00Z", status: "all", limit: 500 },
        toolCtx,
      );

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.filterGroups[0].filters).toEqual([
        { propertyName: "associations.contact", operator: "EQ", value: "c-1" },
        { propertyName: "hs_timestamp", operator: "GTE", value: new Date("2026-04-06").toISOString() },
        { propertyName: "hs_timestamp", operator: "LTE", value: "2026-04-12T18:00:00.000Z" },
      ]);
      expect(body.limit).toBe(50);
      expect(result).toEqual({ found: 0, tasks: [] });
    });

    it("resolves the contact from phone", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch
        .mockResolvedValueOnce(createMockResponse(JSON.stringify({ results: [{ id: "c-9" }] })))
        .mockResolvedValueOnce(createMockResponse(JSON.stringify({ total: 0, results: [] })));

      await tool.execute({ ...baseParams, phone: "+14155550100" }, toolCtx);

      expect(mockFetch.mock.calls[0][0]).toBe("https://api.hubapi.com/crm/v3/objects/contacts/search");
      const body = JSON.parse(mockFetch.mock.calls[1][1].body);
      expect(body.filterGroups[0].filters[0]).toEqual({ propertyName: "associations.contact", operator: "EQ", value: "c-9" });
    });

    it("returns error when no contact matches the phone", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockResolvedValueOnce(createMockResponse(JSON.stringify({ results: [] })));

      const result = await tool.execute({ ...baseParams, phone: "+14155550100" }, toolCtx);

      expect(result.error).toContain('No contact found in HubSpot with phone "+14155550100"');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("returns the access error when the phone lookup is refused", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockResolvedValueOnce(createMockResponse("{}", { status: 403 }));

      const result = await tool.execute({ ...baseParams, phone: "+14155550100" }, toolCtx);

      expect(result.error).toContain("403");
      expect(result.error).not.toContain("No contact found");
    });

    it("requires contactId or phone", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      const result = await tool.execute({ ...baseParams }, toolCtx);
      expect(result.error).toContain("contactId or phone is required");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects an invalid date", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      const result = await tool.execute({ ...baseParams, contactId: "c-1", dueAfter: "tomorrow-ish" }, toolCtx);
      expect(result.error).toContain("Invalid date format");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns the HubSpot error when the search fails", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockResolvedValueOnce(createMockResponse('{"message": "bad"}', { status: 400 }));
      const result = await tool.execute({ ...baseParams, contactId: "c-1" }, toolCtx);
      expect(result.error).toContain("HubSpot API error (400)");
    });

    it("handles network errors gracefully", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockRejectedValueOnce(new Error("Network failure"));
      const result = await tool.execute({ ...baseParams, contactId: "c-1" }, toolCtx);
      expect(result.error).toContain("HubSpot task search failed");
      expect(result.error).toContain("Network failure");
    });
  });

  describe("action: complete", () => {
    it("returns error when taskId is missing", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      const result = await tool.execute({ ...baseParams, action: "complete" }, toolCtx);
      expect(result.error).toContain("taskId is required");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("marks the task as completed and audits it", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockResolvedValueOnce(
        createMockResponse(JSON.stringify({ id: "t1", properties: { hs_task_status: "COMPLETED" } })),
      );

      const result = await tool.execute({ ...baseParams, action: "complete", taskId: "t1" }, toolCtx);

      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe("https://api.hubapi.com/crm/v3/objects/tasks/t1");
      expect(opts.method).toBe("PATCH");
      expect(JSON.parse(opts.body)).toEqual({ properties: { hs_task_status: "COMPLETED" } });
      expect(result.success).toBe(true);
      expect(result.task).toEqual({ id: "t1", status: "COMPLETED" });
      expect(ctxWithKey.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: "crm.completeTask", success: true }),
      );
    });

    it("returns error when the update fails", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockResolvedValueOnce(createMockResponse('{"message": "not found"}', { status: 404 }));
      const result = await tool.execute({ ...baseParams, action: "complete", taskId: "nope" }, toolCtx);
      expect(result.error).toContain("Task update failed (404)");
    });

    it("explains a refused token", async () => {
      const tool = buildTool(def, ctxWithKey) as any;
      mockFetch.mockResolvedValueOnce(createMockResponse("{}", { status: 403 }));
      const result = await tool.execute({ ...baseParams, action: "complete", taskId: "t1" }, toolCtx);
      expect(result.error).toContain("HubSpot denied access (403)");
    });
  });
});
