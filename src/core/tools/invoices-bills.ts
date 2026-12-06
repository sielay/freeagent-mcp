import { z } from "zod";
import { arrayField, cell, details, field, idFromUrl, moreLine, output, plural, table, totalsByCurrency } from "../format.js";
import { collect } from "../pagination.js";
import { cursor, freeAgentId, fromBeforeTo, isoDate, limit } from "../schemas.js";
import { readTool } from "../tool.js";
import { categoryCode } from "./bank-transactions.js";

const INVOICE_VIEWS = [
  "all",
  "recent_open_or_overdue",
  "open",
  "overdue",
  "open_or_overdue",
  "draft",
  "paid",
  "scheduled_to_email",
  "thank_you_emails",
  "reminder_emails",
] as const;

const BILL_VIEWS = [
  "all",
  "open",
  "overdue",
  "open_or_overdue",
  "open_or_overdue_payments",
  "open_or_overdue_refunds",
  "paid",
  "recurring",
  "hire_purchase",
  "cis",
] as const;

const DOC_COLUMNS = ["id", "reference", "date", "due", "contact", "status", "currency", "total", "due value"];

function docRow(d: unknown): unknown[] {
  return [
    idFromUrl(field(d, "url")),
    field(d, "reference"),
    field(d, "dated_on"),
    field(d, "due_on"),
    idFromUrl(field(d, "contact")),
    field(d, "status"),
    field(d, "currency"),
    field(d, "total_value"),
    field(d, "due_value"),
  ];
}

function docSummary(noun: string, items: unknown[], extra: string): string {
  const total = totalsByCurrency(items, (d) => field(d, "total_value"), (d) => field(d, "currency"));
  const due = totalsByCurrency(items, (d) => field(d, "due_value"), (d) => field(d, "currency"));
  return `${plural(items.length, noun)}${extra}. Total ${total}. Still due ${due}.`;
}

function rangeText(from: string | undefined, to: string | undefined): string {
  return from || to ? `, dated ${from ?? "start"} to ${to ?? "today"}` : "";
}

export const listInvoices = readTool({
  name: "list_invoices",
  title: "Invoices",
  description:
    "List sales invoices with totals per currency and the amount still due. Filter by view, contact, or invoice date. The contact column is a contact ID.",
  inputSchema: z
    .object({
      view: z.enum(INVOICE_VIEWS).default("all").describe("Which invoices, for example open_or_overdue or draft."),
      contact_id: freeAgentId.optional().describe("Only this contact's invoices."),
      from: isoDate.optional().describe("Invoice date on or after, YYYY-MM-DD."),
      to: isoDate.optional().describe("Invoice date on or before, YYYY-MM-DD."),
      limit,
      cursor: cursor.optional(),
    })
    .strict()
    .refine(fromBeforeTo, { error: "`from` must be on or before `to`", path: ["from"] }),
  handler: async (args, { client }) => {
    // FreeAgent's invoice list has no date filter, so dates filter locally over at most 10 pages.
    const dated = args.from !== undefined || args.to !== undefined;
    const result = await collect<unknown>(
      client,
      "/invoices",
      "invoices",
      {
        view: args.view,
        contact: args.contact_id ? client.resourceUrl("contacts", args.contact_id) : undefined,
        sort: "-created_at",
      },
      args.limit,
      args.cursor,
      dated
        ? {
            keep: (i) => {
              const d = field(i, "dated_on");
              return typeof d === "string" && (args.from === undefined || d >= args.from) && (args.to === undefined || d <= args.to);
            },
            maxPages: 10,
            localFilters: { from: args.from, to: args.to },
          }
        : {},
    );
    return output([
      docSummary("invoice", result.items, ` (${args.view}${args.contact_id ? `, contact ${args.contact_id}` : ""}${rangeText(args.from, args.to)})`),
      result.items.length > 0 ? table(DOC_COLUMNS, result.items.map(docRow)) : undefined,
      moreLine(result.nextCursor, result.scanCapped),
    ]);
  },
});

export const getInvoice = readTool({
  name: "get_invoice",
  title: "Invoice detail",
  description: "Get one invoice with its line items, VAT, payments due, and status.",
  inputSchema: z.object({ id: freeAgentId.describe("Invoice ID from list_invoices.") }).strict(),
  handler: async ({ id }, { client }) => {
    const inv = field(await client.get(`/invoices/${id}`), "invoice");
    const items = arrayField(inv, "invoice_items");
    return output([
      `Invoice ${id} (${cell(field(inv, "reference"))}) for contact ${idFromUrl(field(inv, "contact")) ?? "-"}: ${cell(field(inv, "status"))}.`,
      ...details(inv, [
        ["dated_on", "Date"],
        ["due_on", "Due"],
        ["currency", "Currency"],
        ["exchange_rate", "Exchange rate"],
        ["net_value", "Net"],
        ["sales_tax_value", "VAT"],
        ["total_value", "Total"],
        ["paid_value", "Paid"],
        ["due_value", "Due value"],
        ["payment_terms_in_days", "Terms (days)"],
        ["discount_percent", "Discount %"],
        ["ec_status", "EC status"],
        ["written_off_date", "Written off"],
        ["comments", "Comments"],
      ]),
      items.length > 0
        ? table(
            ["description", "type", "quantity", "price", "VAT rate", "category"],
            items.map((it) => [field(it, "description"), field(it, "item_type"), field(it, "quantity"), field(it, "price"), field(it, "sales_tax_rate"), categoryCode(field(it, "category"))]),
          )
        : undefined,
    ]);
  },
});

export const listBills = readTool({
  name: "list_bills",
  title: "Bills",
  description:
    "List supplier bills with totals per currency and the amount still due. Filter by view, contact, or bill date. The contact column is a contact ID.",
  inputSchema: z
    .object({
      view: z.enum(BILL_VIEWS).default("all").describe("Which bills, for example open_or_overdue or paid."),
      contact_id: freeAgentId.optional().describe("Only this supplier's bills."),
      from: isoDate.optional().describe("Bill date on or after, YYYY-MM-DD."),
      to: isoDate.optional().describe("Bill date on or before, YYYY-MM-DD."),
      limit,
      cursor: cursor.optional(),
    })
    .strict()
    .refine(fromBeforeTo, { error: "`from` must be on or before `to`", path: ["from"] }),
  handler: async (args, { client }) => {
    const result = await collect<unknown>(
      client,
      "/bills",
      "bills",
      {
        view: args.view,
        contact: args.contact_id ? client.resourceUrl("contacts", args.contact_id) : undefined,
        from_date: args.from,
        to_date: args.to,
      },
      args.limit,
      args.cursor,
    );
    return output([
      docSummary("bill", result.items, ` (${args.view}${args.contact_id ? `, contact ${args.contact_id}` : ""}${rangeText(args.from, args.to)})`),
      result.items.length > 0 ? table(DOC_COLUMNS, result.items.map(docRow)) : undefined,
      moreLine(result.nextCursor),
    ]);
  },
});

export const getBill = readTool({
  name: "get_bill",
  title: "Bill detail",
  description: "Get one bill with its line items, categories, VAT, and amount due.",
  inputSchema: z.object({ id: freeAgentId.describe("Bill ID from list_bills.") }).strict(),
  handler: async ({ id }, { client }) => {
    const bill = field(await client.get(`/bills/${id}`), "bill");
    const items = arrayField(bill, "bill_items");
    return output([
      `Bill ${id} (${cell(field(bill, "reference"))}) from contact ${idFromUrl(field(bill, "contact")) ?? "-"}: ${cell(field(bill, "status"))}.`,
      ...details(bill, [
        ["dated_on", "Date"],
        ["due_on", "Due"],
        ["currency", "Currency"],
        ["exchange_rate", "Exchange rate"],
        ["net_value", "Net"],
        ["sales_tax_value", "VAT"],
        ["total_value", "Total"],
        ["paid_value", "Paid"],
        ["due_value", "Due value"],
        ["payment_terms_in_days", "Terms (days)"],
        ["ec_status", "EC status"],
        ["comments", "Comments"],
      ]),
      items.length > 0
        ? table(
            ["description", "category", "quantity", "VAT rate", "VAT", "total"],
            items.map((it) => [field(it, "description"), categoryCode(field(it, "category")), field(it, "quantity"), field(it, "sales_tax_rate"), field(it, "sales_tax_value"), field(it, "total_value")]),
          )
        : `Category: ${categoryCode(field(bill, "category")) ?? "-"}`,
    ]);
  },
});

export const listExpenses = readTool({
  name: "list_expenses",
  title: "Expenses",
  description: "List out-of-pocket expense claims and mileage, with totals per currency. Filter by date.",
  inputSchema: z
    .object({
      from: isoDate.optional().describe("First date, YYYY-MM-DD."),
      to: isoDate.optional().describe("Last date, YYYY-MM-DD."),
      limit,
      cursor: cursor.optional(),
    })
    .strict()
    .refine(fromBeforeTo, { error: "`from` must be on or before `to`", path: ["from"] }),
  handler: async (args, { client }) => {
    const result = await collect<unknown>(client, "/expenses", "expenses", { from_date: args.from, to_date: args.to }, args.limit, args.cursor);
    const total = totalsByCurrency(result.items, (e) => field(e, "gross_value"), (e) => field(e, "currency"));
    return output([
      `${plural(result.items.length, "expense")}${rangeText(args.from, args.to)}. Total ${total}.`,
      result.items.length > 0
        ? table(
            ["id", "date", "user", "category", "currency", "gross", "VAT", "description"],
            result.items.map((e) => [
              idFromUrl(field(e, "url")),
              field(e, "dated_on"),
              idFromUrl(field(e, "user")),
              categoryCode(field(e, "category")),
              field(e, "currency"),
              field(e, "gross_value"),
              field(e, "sales_tax_value"),
              field(e, "description"),
            ]),
          )
        : undefined,
      moreLine(result.nextCursor),
    ]);
  },
});
