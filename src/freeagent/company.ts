import { z } from "zod";
import { FreeAgentApiError, type FreeAgentClient } from "./client.js";

export interface CompanyIdentity {
  id: string;
  name: string;
  subdomain: string | undefined;
}

const companyResponse = z.object({
  company: z.object({
    id: z.union([z.string(), z.number()]).transform(String),
    name: z.string(),
    subdomain: z.string().optional(),
  }),
});

export async function fetchCompanyIdentity(client: FreeAgentClient): Promise<CompanyIdentity> {
  const parsed = companyResponse.safeParse(await client.get("/company"));
  if (!parsed.success || !/^\d{1,20}$/.test(parsed.data.company.id)) {
    throw new FreeAgentApiError("bad_response");
  }
  const { id, name, subdomain } = parsed.data.company;
  return { id, name, subdomain };
}

export class CompanyNotAllowedError extends Error {
  override name = "CompanyNotAllowedError";
  constructor() {
    super("The FreeAgent company does not match ALLOWED_FREEAGENT_COMPANY_ID. Tokens were discarded.");
  }
}

/**
 * Throws CompanyNotAllowedError unless the token belongs to the allowed company.
 * FreeAgent's company `url` is the same for every company, so the check uses `id`.
 */
export async function assertAllowedCompany(
  client: FreeAgentClient,
  allowedCompanyId: string,
): Promise<CompanyIdentity> {
  const company = await fetchCompanyIdentity(client);
  if (company.id !== allowedCompanyId) throw new CompanyNotAllowedError();
  return company;
}
