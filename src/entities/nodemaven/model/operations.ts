import { nmApi, type NmApi, type NmQueryValue } from "./api.ts";

/** Typed coverage of the 44 in-scope NodeMaven operations.
 *  Every call goes through the Rust `nm_request` command: the API
 *  key stays in the OS vault, redirects are refused there, and
 *  proxy passwords come back masked. Checkout operations are not
 *  represented here at all. */

export type NmConnectionType = "residential" | "mobile";
export type NmProxyType = "residential" | "mobile" | "isp";
export type NmProtocol = "http" | "socks5";
export type NmSessionMode = "rotating" | "sticky" | "no_rotation";

export type NmAccountStatus = {
    traffic_allowed: boolean;
    reason_code: string;
    reason: string;
    /** Null on an account with no subscription plan (a traffic-only
     *  account): the provider's serializer calls the field required,
     *  but the real payload can carry null here. */
    subscription: {
        status: string;
        plan_name: string;
        enabled: boolean;
        valid_until: string | null;
    } | null;
    /** Null when the provider sends no restriction list. */
    restrictions: { code: string; detail: string }[] | null;
    balance: { traffic_remaining: number; updated_at: string };
};

export type NmAccountBalance = { traffic_remaining: number; updated_at: string };

export type NmUsersMe = {
    proxy_username: string;
    /** Always the fixed mask: Rust replaces the clear-text value. */
    proxy_password: string;
    email: string;
    data: number;
    subscription_status: string;
    is_traffic_frozen: string;
};

export type NmApiKey = {
    id?: string;
    name: string;
    enabled?: boolean;
    expires_at?: string | null;
    created_at: string;
};
export type NmApiKeyCreated = NmApiKey & { secret: string };

export type NmLocationQuery = {
    limit?: number;
    offset?: number;
    connection_type?: NmConnectionType;
    ipv4_only?: boolean;
    udp_support?: boolean;
    quic_support?: boolean;
    name?: string;
    code?: string;
    country__code?: string;
    region__code?: string;
    city__code?: string;
    zip?: string;
};
export type NmPaged<T> = { results: T[]; count?: number; next?: string | null; previous?: string | null };
export type NmCountry = { code: string; name: string; effective_availability?: number; udp_supported?: boolean; quic_supported?: boolean };
export type NmRegion = NmCountry & { country: string };
export type NmCity = NmCountry & { country: string; region: string };
export type NmIsp = { code: string; name: string; effective_availability?: number };
export type NmZipCode = { zip: string; country: string; region: string; city: string; effective_availability?: number; udp_supported?: boolean; quic_supported?: boolean };
export type NmIspsResponse = { country: string; region: string; city: string; isps: NmIsp[] };
export type NmIspsByRegion = { country: string; regions: { code: string; name: string; isps: NmIsp[] }[] };
export type NmIspsByCity = { country: string; region: string; cities: { code: string; name: string; region_code?: string; region_name?: string; isps: NmIsp[] }[] };
export type NmZipByRegion = { country: string; regions: { code: string; name: string; zipcodes: { zip: string; availability?: number }[] }[] };
export type NmZipByCity = { country: string; region: string; cities: { code: string; name: string; region_code?: string; region_name?: string; zipcodes: { zip: string; availability?: number }[] }[] };

export type NmStatisticsQuery = {
    proxy_username: string;
    timezone?: string;
    start?: string;
    end?: string;
    period?: "today" | "hours24";
    request_source?: "proxy" | "browser";
    granularity?: string;
    limit?: number;
};
export type NmStatisticsSeries = { labels: string[]; data: number[] };
export type NmStatisticsDomains = { data: { domain_name: string; requests: number; data: number }[] };

export type NmSubUser = {
    id: string;
    proxy_username: string;
    /** Always the fixed mask in values returned by `nm_request`. */
    proxy_password: string;
    is_default_user: boolean;
    is_traffic_limited: boolean;
    used_traffic: number;
    traffic_limit: number;
};
export type NmSubUserEnvelope = {
    success: boolean;
    payload: NmSubUser | NmSubUser[];
    errors: Record<string, unknown>;
    description: string;
};
export type NmSubUserCreate = {
    proxy_username: string;
    proxy_password: string;
    is_traffic_limited?: boolean;
    traffic_limit?: number;
};
export type NmSubUserUpdate = {
    id: string;
    proxy_username?: string;
    proxy_password?: string;
    is_traffic_limited?: boolean | null;
    traffic_limit?: number | null;
    used_traffic?: number;
    traffic_limit_increment_bytes?: number | null;
};

export type NmWhitelistIp = {
    id?: string;
    ip?: string;
    name?: string;
    ports?: Record<string, unknown>[];
    country_code?: string | null;
    region_code?: string | null;
    city_code?: string | null;
    isp_code?: string | null;
    user_id: string;
    updated: string;
    created: string;
    ttl?: number;
    protocol?: string;
    quality_filter_enabled?: boolean;
    number_of_proxies?: number;
    sticky: boolean;
    is_duplicated: boolean;
    type?: NmConnectionType;
};
export type NmWhitelistUpsert = {
    id?: string;
    ip: string;
    name?: string;
    sticky?: boolean;
    ttl?: number;
    protocol?: "HTTP" | "SOCKS5";
    type?: NmConnectionType;
    quality_filter_enabled?: boolean;
    ports_count: number;
    country?: string;
    region?: string;
    city?: string;
    isp?: string;
};

export type NmWebhook = {
    id: string;
    url: string;
    events: string[];
    description: string;
    enabled: boolean;
    config?: Record<string, { thresholds_bytes: number[] }>;
    last_delivery: { at: string; status: "success" | "failed"; response_code: number | null } | null;
    created_at: string;
};
export type NmWebhookInput = {
    url: string;
    events: string[];
    description?: string;
    enabled?: boolean;
    config?: Record<string, { thresholds_bytes: number[] }>;
};
export type NmWebhookCreated = NmWebhook & { secret: string };
export type NmWebhookRotated = { id: string; secret: string; previous_secret_valid_until: string | null };
export type NmEventType = { type: string; category: string; description: string; config_fields: { name: string; type: string; description: string }[] };

export type NmGatewayCapabilities = {
    product: string;
    protocols: string[];
    session_modes: string[];
    targeting_levels: string[];
    ttl_seconds: { min: number; max: number };
};
export type NmIspCapabilities = {
    product: string;
    protocols: string[];
    plans: { id: number; duration_days: number; name: string; description: string }[];
    locations: { name: string; value: string; quantity: number }[];
};
export type NmCapabilities = NmGatewayCapabilities | NmIspCapabilities;

export type NmLocationCheckRequest = {
    credentials: { username: string; password: string };
    config: {
        proxy_type: NmProxyType;
        protocol?: NmProtocol;
        session_mode?: NmSessionMode;
        ttl_seconds?: number;
        targeting?: { country?: string; region?: string; city?: string; isp?: string; zipcode?: string };
    };
    timeout_seconds?: number;
};
export type NmLocationCheck = {
    status: "ok" | "failed";
    exit_ip: string;
    observed: { country: string; region: string; city: string; zip: string; isp: string };
    location_match: boolean;
    mismatched: { level: string; expected: string; observed: string }[];
    isp: string;
    proxy_type: string;
    latency_ms: number;
    checked_at: string;
    error_code?: string | null;
    error_message?: string | null;
};

export type NmNotification = {
    id?: string;
    notification_id?: string;
    title?: string;
    message?: string;
    text?: string;
    created_at?: string;
    [key: string]: unknown;
};

export type NmLlmPlatform = "chatgpt" | "gemini" | "perplexity";
export type NmLlmLocation = { country: string; region?: string; city?: string };
export type NmLlmSubmit = { questions: string[]; platforms: NmLlmPlatform[]; locations: NmLlmLocation[] };
export type NmLlmBatch = {
    request_id: string;
    results: {
        id: string;
        request_id: string;
        platform: string;
        question: string;
        country: string;
        region: string;
        city: string;
        status: "pending" | "success" | "failed";
        raw_response: string;
        created: string;
        updated: string;
    }[];
};
export type NmLlmBalance = { balance: number };

/** Normalises a list answer to its item array. The provider wraps
 *  some lists in the { success, payload, errors, description }
 *  envelope (/notifications/ and /sub-users/ answer so — captured
 *  from a real account), others in { results }, and a bare array
 *  stays possible; whichever arrived, only object items survive.
 *  Anything else — an unexpected object, a null body, a payload
 *  that is not a list — becomes an empty list, so a shape the
 *  client did not expect degrades to an empty panel, never to a
 *  render-time throw on a non-array. */
export function nmListFrom<T>(raw: unknown): T[] {
    const list: unknown = Array.isArray(raw)
        ? raw
        : raw !== null && typeof raw === "object"
            ? "payload" in raw
                ? (raw as { payload?: unknown }).payload
                : "results" in raw
                    ? (raw as { results?: unknown }).results
                    : undefined
            : undefined;
    if (!Array.isArray(list)) return [];
    return list.filter((x): x is T => x !== null && typeof x === "object" && !Array.isArray(x));
}

function cleanQuery(query?: Record<string, NmQueryValue>): Record<string, NmQueryValue> | undefined {
    if (!query) return undefined;
    const out: Record<string, NmQueryValue> = {};
    for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== "") out[key] = value;
    }
    return Object.keys(out).length ? out : undefined;
}

export function createNmOperations(api: NmApi) {
    const call = <T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, query?: Record<string, NmQueryValue>, body?: unknown): Promise<T> =>
        api.request<T>({ method, path, query: cleanQuery(query), body });
    const location = <T>(path: string, query: NmLocationQuery = {}): Promise<T> =>
        call<T>("GET", path, { limit: 50, offset: 0, ...query });

    return {
        // Account and identity (3)
        getAccount: () => call<NmAccountStatus>("GET", "/account/"),
        getAccountBalance: () => call<NmAccountBalance>("GET", "/account/balance/"),
        getUsersMe: () => call<NmUsersMe>("GET", "/users/me"),

        // API keys (5)
        listApiKeys: () => call<{ results: NmApiKey[] }>("GET", "/api-keys"),
        createApiKey: (body: { name: string; expires_at?: string | null }) => call<NmApiKeyCreated>("POST", "/api-keys", undefined, body),
        revokeAllApiKeys: () => call<{ revoked: number }>("POST", "/api-keys/revoke-all"),
        getApiKey: (id: string) => call<NmApiKey>("GET", `/api-keys/${encodeURIComponent(id)}`),
        revokeApiKey: (id: string) => call<null>("DELETE", `/api-keys/${encodeURIComponent(id)}`),

        // Locations (10)
        locationsAllDoc: (query?: NmLocationQuery) => location<unknown>("/locations/all-doc/", query),
        locationCountries: (query?: NmLocationQuery) => location<NmPaged<NmCountry>>("/locations/countries/", query),
        locationRegions: (query: NmLocationQuery) => location<NmPaged<NmRegion>>("/locations/regions/", query),
        locationCities: (query: NmLocationQuery) => location<NmPaged<NmCity>>("/locations/cities/", query),
        locationIsps: (query: NmLocationQuery) => location<NmIspsResponse>("/locations/isps/", query),
        locationIspsByRegion: (query: NmLocationQuery) => location<NmIspsByRegion>("/locations/isps/regions/", query),
        locationIspsByCity: (query: NmLocationQuery) => location<NmIspsByCity>("/locations/isps/cities/", query),
        locationZipcodes: (query: NmLocationQuery) => location<NmPaged<NmZipCode>>("/locations/zipcodes/", query),
        locationZipcodesByRegion: (query: NmLocationQuery) => location<NmZipByRegion>("/locations/zipcodes/regions/", query),
        locationZipcodesByCity: (query: NmLocationQuery) => location<NmZipByCity>("/locations/zipcodes/cities/", query),

        // Statistics (3)
        statisticsData: (query: NmStatisticsQuery) => call<NmStatisticsSeries>("GET", "/statistics/data/", { ...query }),
        statisticsRequests: (query: NmStatisticsQuery) => call<NmStatisticsSeries>("GET", "/statistics/requests/", { ...query }),
        statisticsDomains: (query: NmStatisticsQuery) => call<NmStatisticsDomains>("GET", "/statistics/domains/", { ...query }),

        // Sub-users (5)
        listSubUsers: (query?: { page?: number; per_page?: number; id?: string }) => call<NmSubUserEnvelope>("GET", "/sub-users/", query),
        createSubUser: (body: NmSubUserCreate) => call<NmSubUserEnvelope>("POST", "/sub-users/", undefined, body),
        updateSubUser: (body: NmSubUserUpdate) => call<NmSubUserEnvelope>("PUT", "/sub-users/", undefined, body),
        deleteSubUser: (id: string) => call<null>("DELETE", "/sub-users/", { id }),
        resetSubUsersUsage: (ids: string[]) => call<NmSubUserEnvelope>("POST", "/sub-users/reset/usage", undefined, { ids }),

        // IP whitelist (4)
        listWhitelist: (query?: { page?: number; page_size?: number }) => call<NmPaged<NmWhitelistIp>>("GET", "/whitelist/ips", query),
        upsertWhitelist: (body: NmWhitelistUpsert) => call<{ message: string }>("POST", "/whitelist/ip/upsert", undefined, body),
        getWhitelist: (id: string) => call<NmWhitelistIp>("GET", `/whitelist/ip/${encodeURIComponent(id)}`),
        deleteWhitelist: (id: string) => call<{ message: string }>("DELETE", `/whitelist/ip/${encodeURIComponent(id)}`),

        // Webhooks (7)
        webhookEventTypes: () => call<{ results: NmEventType[] }>("GET", "/webhooks/event-types"),
        createWebhook: (body: NmWebhookInput) => call<NmWebhookCreated>("POST", "/webhooks", undefined, body),
        listWebhooks: () => call<{ results: NmWebhook[] }>("GET", "/webhooks"),
        getWebhook: (id: string) => call<NmWebhook>("GET", `/webhooks/${encodeURIComponent(id)}`),
        updateWebhook: (id: string, body: NmWebhookInput) => call<NmWebhook>("PUT", `/webhooks/${encodeURIComponent(id)}`, undefined, body),
        rotateWebhookSecret: (id: string, graceHours?: number) =>
            call<NmWebhookRotated>("POST", `/webhooks/${encodeURIComponent(id)}/rotate-secret`, undefined, graceHours === undefined ? {} : { grace_hours: graceHours }),
        deleteWebhook: (id: string) => call<null>("DELETE", `/webhooks/${encodeURIComponent(id)}`),

        // Proxy configuration and checks (2)
        proxyCapabilities: (product: NmProxyType) => call<NmCapabilities>("GET", "/proxy-capabilities/", { product }),
        checkProxyLocation: (body: NmLocationCheckRequest) => call<NmLocationCheck>("POST", "/proxy-checks/location", undefined, body),

        // Notifications (2). The real answer is the envelope
        // { success, payload, errors, description } (captured from
        // the owner's account), not the bare array the type once
        // claimed: the raw answer is normalised before it can
        // reach a render.
        listNotifications: async () => nmListFrom<NmNotification>(await call<unknown>("GET", "/notifications/")),
        markNotificationRead: (id: string) => call<null>("DELETE", `/notifications/${encodeURIComponent(id)}`),

        // AI Brand Visibility / LLM (3)
        submitLlm: (body: NmLlmSubmit) => call<NmLlmBatch>("POST", "/llm/submit/", undefined, body),
        getLlmResults: (requestId: string) => call<NmLlmBatch>("GET", `/llm/results/${encodeURIComponent(requestId)}/`),
        getLlmBalance: () => call<NmLlmBalance>("GET", "/llm/balance/"),
    };
}

export type NmOperations = ReturnType<typeof createNmOperations>;
export const nmOps = createNmOperations(nmApi);
