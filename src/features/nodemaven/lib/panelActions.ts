import {
    formatNmDate,
    gbToBytes,
    completeWebhookUpdate,
} from "../../../entities/nodemaven/lib/format.ts";
import type {
    NmLlmBatch,
    NmOperations,
    NmStatisticsQuery,
    NmSubUserCreate,
    NmWebhook,
    NmWebhookInput,
} from "../../../entities/nodemaven/model/operations.ts";

/** Panel-level actions over the typed operations. Keeping the
 *  conversions and the multi-step flows here (plain TypeScript,
 *  no React) is what lets the panels be tested against a mocked
 *  transport without rendering the page. */

export function subUserCreateFromGb(input: {
    username: string;
    password: string;
    limitGb?: number | null;
}): NmSubUserCreate {
    const limited = input.limitGb !== undefined && input.limitGb !== null;
    return {
        proxy_username: input.username.trim(),
        proxy_password: input.password,
        is_traffic_limited: limited,
        traffic_limit: limited ? gbToBytes(input.limitGb!) : undefined,
    };
}

export function subUserLimitUpdate(id: string, limitGb: number | null) {
    return limitGb === null
        ? { id, is_traffic_limited: false, traffic_limit: null }
        : { id, is_traffic_limited: true, traffic_limit: gbToBytes(limitGb) };
}

export function statisticsQuery(input: {
    username: string;
    start: string;
    end: string;
    source: "proxy" | "browser";
}): NmStatisticsQuery {
    return {
        proxy_username: input.username.trim(),
        start: input.start ? formatNmDate(input.start) : undefined,
        end: input.end ? formatNmDate(input.end) : undefined,
        request_source: input.source,
    };
}

/** Saving a webhook: a create returns its one-time secret; an
 *  update of an existing webhook sends the complete replacement
 *  object and returns no secret. */
export async function saveWebhook(
    ops: NmOperations,
    existing: NmWebhook | null,
    input: NmWebhookInput,
): Promise<{ webhook: NmWebhook; secret: string | null }> {
    if (!existing) {
        const created = await ops.createWebhook(input);
        const { secret, ...webhook } = created;
        return { webhook, secret };
    }
    const webhook = await ops.updateWebhook(existing.id, completeWebhookUpdate(existing, input));
    return { webhook, secret: null };
}

/** The AI Brand Visibility panel's model. Construction and a
 *  balance refresh never submit a query: submission happens only
 *  in `submit`, which the UI calls from its explicit button. The
 *  LLM credit balance is its own field and is never mixed with
 *  proxy traffic figures. */
export class LlmPanelModel {
    llmBalance: number | null = null;
    batch: NmLlmBatch | null = null;
    private ops: NmOperations;

    constructor(ops: NmOperations) {
        this.ops = ops;
    }

    async refreshBalance(): Promise<number> {
        const { balance } = await this.ops.getLlmBalance();
        this.llmBalance = balance;
        return balance;
    }

    async submit(input: {
        questions: string[];
        platforms: ("chatgpt" | "gemini" | "perplexity")[];
        country: string;
        region?: string;
        city?: string;
    }): Promise<NmLlmBatch> {
        if (!input.questions.length) throw new Error("questions required");
        if (!input.platforms.length) throw new Error("platforms required");
        if (!input.country.trim()) throw new Error("country required");
        this.batch = await this.ops.submitLlm({
            questions: input.questions,
            platforms: input.platforms,
            locations: [{ country: input.country.trim(), region: input.region || undefined, city: input.city || undefined }],
        });
        return this.batch;
    }

    async refreshResults(): Promise<NmLlmBatch | null> {
        if (!this.batch) return null;
        this.batch = await this.ops.getLlmResults(this.batch.request_id);
        return this.batch;
    }
}
