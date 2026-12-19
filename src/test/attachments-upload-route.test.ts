import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/api-auth", () => ({
  getAuthenticatedOrg: vi.fn(),
  isAuthError: (r: unknown) => r instanceof Response,
  requireOrgRole: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  db: {
    organization: { findUnique: vi.fn() },
    invoice: { findFirst: vi.fn() },
    attachment: { create: vi.fn() },
  },
}));

vi.mock("@/server/services/storage", () => ({
  uploadFile: vi.fn(),
}));

import { POST } from "@/app/api/attachments/route";
import { getAuthenticatedOrg, requireOrgRole } from "@/lib/api-auth";
import { db } from "@/server/db";
import { uploadFile } from "@/server/services/storage";

const AUTH = { user: { id: "sb-user-1" }, orgId: "org-1" };

function makeReq() {
  const form = new FormData();
  form.set("file", new File(["hello"], "note.txt", { type: "text/plain" }));
  form.set("context", "INVOICE");
  form.set("contextId", "inv-1");
  return new Request("http://localhost/api/attachments", { method: "POST", body: form });
}

describe("POST /api/attachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthenticatedOrg).mockResolvedValue(AUTH);
  });

  it("refuses a VIEWER (read-only role) before touching storage", async () => {
    vi.mocked(requireOrgRole).mockResolvedValue(
      Response.json({ error: "Insufficient permissions" }, { status: 403 }),
    );

    const res = await POST(makeReq() as any);

    expect(res.status).toBe(403);
    expect(requireOrgRole).toHaveBeenCalledWith(AUTH, "OWNER", "ADMIN", "ACCOUNTANT");
    expect(uploadFile).not.toHaveBeenCalled();
    expect(db.attachment.create).not.toHaveBeenCalled();
  });

  it("lets a writer role upload to a record in its own org", async () => {
    vi.mocked(requireOrgRole).mockResolvedValue(null);
    vi.mocked(db.organization.findUnique).mockResolvedValue({ id: "org-1" } as any);
    vi.mocked(db.invoice.findFirst).mockResolvedValue({ id: "inv-1" } as any);
    vi.mocked(uploadFile).mockResolvedValue({ path: "org-1/invoice/inv-1/note.txt" } as any);
    vi.mocked(db.attachment.create).mockResolvedValue({ id: "att-1" } as any);

    const res = await POST(makeReq() as any);

    expect(res.status).toBe(200);
    expect(uploadFile).toHaveBeenCalled();
    expect(db.attachment.create).toHaveBeenCalled();
  });
});
