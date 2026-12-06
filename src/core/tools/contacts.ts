import { z } from "zod";
import { contactName, details, field, idFromUrl, moreLine, output, plural, table } from "../format.js";
import { collect } from "../pagination.js";
import { cursor, freeAgentId, limit } from "../schemas.js";
import { readTool } from "../tool.js";

const VIEWS = [
  "active",
  "all",
  "clients",
  "suppliers",
  "active_projects",
  "completed_projects",
  "open_clients",
  "open_suppliers",
  "hidden",
] as const;

export const listContacts = readTool({
  name: "list_contacts",
  title: "Contacts",
  description:
    "List clients and suppliers. Filter with view (default active). Use the ID with get_contact, list_invoices, or list_bills.",
  inputSchema: z
    .object({
      view: z.enum(VIEWS).default("active").describe("Which contacts. open_clients have unpaid invoices; open_suppliers have unpaid bills."),
      updated_since: z.iso.datetime({ offset: true }).optional().describe("Only contacts changed since this ISO 8601 time."),
      limit,
      cursor: cursor.optional(),
    })
    .strict(),
  handler: async (args, { client }) => {
    const result = await collect<unknown>(
      client,
      "/contacts",
      "contacts",
      { view: args.view, sort: "name", updated_since: args.updated_since },
      args.limit,
      args.cursor,
    );
    const rows = result.items.map((c) => [
      idFromUrl(field(c, "url")),
      contactName(c),
      field(c, "email"),
      field(c, "town"),
      field(c, "country"),
      field(c, "active_projects_count"),
    ]);
    const total = result.totalCount !== undefined ? ` of ${result.totalCount}` : "";
    return output([
      `${plural(rows.length, "contact")}${total} (${args.view}).`,
      rows.length > 0 ? table(["id", "name", "email", "town", "country", "active projects"], rows) : undefined,
      moreLine(result.nextCursor),
    ]);
  },
});

export const getContact = readTool({
  name: "get_contact",
  title: "Contact detail",
  description: "Get one contact's details: name, email, phone, address, payment terms, and VAT settings.",
  inputSchema: z.object({ id: freeAgentId.describe("Contact ID from list_contacts.") }).strict(),
  handler: async ({ id }, { client }) => {
    const c = field(await client.get(`/contacts/${id}`), "contact");
    return output([
      `Contact ${id}: ${contactName(c) ?? "(no name)"}.`,
      ...details(c, [
        ["organisation_name", "Organisation"],
        ["first_name", "First name"],
        ["last_name", "Last name"],
        ["email", "Email"],
        ["billing_email", "Billing email"],
        ["phone_number", "Phone"],
        ["mobile", "Mobile"],
        ["address1", "Address 1"],
        ["address2", "Address 2"],
        ["address3", "Address 3"],
        ["town", "Town"],
        ["region", "Region"],
        ["postcode", "Postcode"],
        ["country", "Country"],
        ["default_payment_terms_in_days", "Payment terms (days)"],
        ["charge_sales_tax", "Charge VAT"],
        ["sales_tax_registration_number", "VAT number"],
        ["status", "Status"],
        ["active_projects_count", "Active projects"],
        ["created_at", "Created"],
        ["updated_at", "Updated"],
      ]),
    ]);
  },
});
