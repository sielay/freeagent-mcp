import { z } from "zod";
import { cell, output } from "../format.js";
import { readTool } from "../tool.js";

const FIELDS: [key: string, label: string][] = [
  ["name", "Name"],
  ["id", "Company ID"],
  ["type", "Type"],
  ["currency", "Currency"],
  ["subdomain", "Subdomain"],
  ["company_registration_number", "Registration number"],
  ["company_start_date", "Start date"],
  ["first_accounting_year_end", "First accounting year end"],
  ["sales_tax_registration_status", "VAT status"],
  ["sales_tax_registration_number", "VAT number"],
  ["sales_tax_effective_date", "VAT effective date"],
];

export const getCompany = readTool({
  name: "get_company",
  title: "Company details",
  description:
    "Get the connected FreeAgent company: name, ID, type, currency, registration and VAT status.",
  inputSchema: z.object({}).strict(),
  handler: async (_args, { client }) => {
    const body = await client.get("/company");
    const company =
      body && typeof body === "object" && "company" in body
        ? (body.company as Record<string, unknown>)
        : {};
    const lines = FIELDS.filter(([key]) => company[key] !== undefined && company[key] !== null).map(
      ([key, label]) => `${label}: ${cell(company[key], 120)}`,
    );
    return output([`Company: ${cell(company["name"])} (${client.environment})`, ...lines]);
  },
});
