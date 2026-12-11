import type { HttpResult } from '@formless63/provider-http';
import { z } from 'zod';
import type { RequestOptions } from './client.ts';
import { invalidInput, invalidResponse } from './errors.ts';
import type { Transport } from './transport.ts';

export const EBAY_SCOPE_SELL_ACCOUNT_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.account.readonly';
export const EBAY_SCOPE_SELL_ACCOUNT = 'https://api.ebay.com/oauth/api_scope/sell.account';
export const EBAY_SCOPE_SELL_INVENTORY = 'https://api.ebay.com/oauth/api_scope/sell.inventory';
type Get = (
  operation: string,
  path: string,
  query: Record<string, string>,
  signal: AbortSignal | undefined
) => Promise<HttpResult>;
const digits = z.string().regex(/^\d{1,30}$/);
function numericId(value: string) {
  if (!digits.safeParse(value).success) throw invalidInput('invalid category or tree identifier');
  return value;
}
const aspect = z.object({
  localizedAspectName: z.string(),
  aspectConstraint: z.object({
    aspectRequired: z.boolean(),
    aspectMode: z.enum(['FREE_TEXT', 'SELECTION_ONLY']),
    itemToAspectCardinality: z.enum(['SINGLE', 'MULTI'])
  }),
  aspectValues: z
    .array(
      z.object({
        localizedValue: z.string(),
        valueConstraints: z
          .array(
            z.object({
              applicableForLocalizedAspectName: z.string(),
              applicableForLocalizedAspectValues: z.array(z.string())
            })
          )
          .optional()
      })
    )
    .optional()
});
const policy = z.object({
  categoryId: digits,
  categoryTreeId: digits,
  itemConditionRequired: z.boolean().optional(),
  itemConditions: z
    .array(
      z.object({
        conditionId: digits,
        conditionDescription: z.string().optional(),
        usage: z.string().optional(),
        conditionDescriptors: z
          .array(
            z.object({
              conditionDescriptorId: digits,
              conditionDescriptorName: z.string().optional(),
              conditionDescriptorConstraint: z
                .object({ usage: z.string().optional(), mode: z.string().optional(), cardinality: z.string().optional() })
                .optional(),
              conditionDescriptorValues: z
                .array(z.object({ conditionDescriptorValueId: digits, conditionDescriptorValueName: z.string().optional() }))
                .optional()
            })
          )
          .optional()
      })
    )
    .optional()
});
export function createListingMetadata(get: Get, t: Transport, marketplace: string) {
  return {
    async defaultTree(o?: RequestOptions) {
      const op = 'taxonomy.defaultTree';
      const res = await get(
        op,
        '/commerce/taxonomy/v1/get_default_category_tree_id',
        { marketplace_id: marketplace },
        o?.signal
      );
      const r = t.json(res, op, z.object({ categoryTreeId: digits, categoryTreeVersion: z.string() }));
      return { id: r.categoryTreeId, version: r.categoryTreeVersion };
    },
    async category(treeId: string, categoryId: string, o?: RequestOptions) {
      const op = 'taxonomy.category',
        res = await get(
          op,
          `/commerce/taxonomy/v1/category_tree/${numericId(treeId)}/get_category_subtree`,
          { category_id: numericId(categoryId) },
          o?.signal
        );
      const node = z.object({
        category: z.object({ categoryId: digits, categoryName: z.string() }),
        leafCategoryTreeNode: z.boolean().optional()
      });
      const r = t.json(
        res,
        op,
        z.object({ categoryTreeId: digits, categoryTreeVersion: z.string(), categorySubtreeNode: node })
      );
      if (r.categoryTreeId !== treeId || r.categorySubtreeNode.category.categoryId !== categoryId)
        throw invalidResponse(op, 'inconsistent eBay category identity');
      return {
        id: categoryId,
        name: r.categorySubtreeNode.category.categoryName,
        leaf: r.categorySubtreeNode.leafCategoryTreeNode === true,
        treeId,
        treeVersion: r.categoryTreeVersion
      };
    },
    async suggestions(treeId: string, query: string, o?: RequestOptions) {
      const op = 'taxonomy.suggestions';
      if (!z.string().trim().min(1).max(350).safeParse(query).success)
        throw invalidInput('invalid category suggestion query');
      const res = await get(
        op,
        `/commerce/taxonomy/v1/category_tree/${numericId(treeId)}/get_category_suggestions`,
        { q: query },
        o?.signal
      );
      if (res.status === 204) return [];
      const r = t.json(
        res,
        op,
        z.object({
          categoryTreeId: digits,
          categoryTreeVersion: z.string(),
          categorySuggestions: z.array(z.object({ category: z.object({ categoryId: digits, categoryName: z.string() }) }))
        })
      );
      if (r.categoryTreeId !== treeId) throw invalidResponse(op, 'inconsistent eBay category tree identity');
      return r.categorySuggestions.map((s) => ({
        id: s.category.categoryId,
        name: s.category.categoryName,
        treeId,
        treeVersion: r.categoryTreeVersion
      }));
    },
    async aspects(treeId: string, categoryId: string, o?: RequestOptions) {
      const op = 'taxonomy.aspects';
      const res = await get(
        op,
        `/commerce/taxonomy/v1/category_tree/${numericId(treeId)}/get_item_aspects_for_category`,
        { category_id: numericId(categoryId) },
        o?.signal
      );
      if (res.status === 204) return [];
      return t
        .json(res, op, z.object({ aspects: z.array(aspect) }))
        .aspects.map((a) => ({
          name: a.localizedAspectName,
          required: a.aspectConstraint.aspectRequired,
          mode: a.aspectConstraint.aspectMode,
          allowsMultiple: a.aspectConstraint.itemToAspectCardinality === 'MULTI',
          values: (a.aspectValues ?? []).map((v) => ({
            value: v.localizedValue,
            constraints: (v.valueConstraints ?? []).map((c) => ({
              aspect: c.applicableForLocalizedAspectName,
              values: c.applicableForLocalizedAspectValues
            }))
          }))
        }));
    },
    async conditions(categoryId: string, o?: RequestOptions) {
      const op = 'metadata.conditions',
        res = await get(
          op,
          `/sell/metadata/v1/marketplace/${marketplace}/get_item_condition_policies`,
          { filter: `categoryIds:{${numericId(categoryId)}}` },
          o?.signal
        );
      if (res.status === 204) return null;
      const matches = t
        .json(res, op, z.object({ itemConditionPolicies: z.array(policy) }))
        .itemConditionPolicies.filter((x) => x.categoryId === categoryId);
      if (matches.length > 1) throw invalidResponse(op, 'eBay returned multiple category condition policies');
      const p = matches[0];
      return p
        ? {
            categoryId: p.categoryId,
            treeId: p.categoryTreeId,
            required: p.itemConditionRequired ?? null,
            conditions: (p.itemConditions ?? []).map((c) => ({
              id: c.conditionId,
              label: c.conditionDescription ?? null,
              usage: c.usage ?? null,
              descriptors: (c.conditionDescriptors ?? []).map((d) => ({
                id: d.conditionDescriptorId,
                name: d.conditionDescriptorName ?? null,
                usage: d.conditionDescriptorConstraint?.usage ?? null,
                mode: d.conditionDescriptorConstraint?.mode ?? null,
                cardinality: d.conditionDescriptorConstraint?.cardinality ?? null,
                values: (d.conditionDescriptorValues ?? []).map((v) => ({
                  id: v.conditionDescriptorValueId,
                  name: v.conditionDescriptorValueName ?? null
                }))
              }))
            }))
          }
        : null;
    }
  };
}
export type EbayListingMetadata = ReturnType<typeof createListingMetadata>;
export type EbayPolicyKind = 'payment' | 'fulfillment' | 'return';
export function createBusinessPolicies(
  get: Get,
  t: Transport,
  marketplace: string,
  secrets: () => string[],
  check: () => void
) {
  return async (kind: EbayPolicyKind, o?: RequestOptions) => {
    check();
    if (!['payment', 'fulfillment', 'return'].includes(kind)) throw invalidInput('invalid business policy kind');
    const op = 'account.policies',
      res = await get(op, `/sell/account/v1/${kind}_policy`, { marketplace_id: marketplace }, o?.signal);
    if (res.status === 204) return [];
    const entry = z.object({
      name: z.string(),
      marketplaceId: z.string(),
      categoryTypes: z.array(z.object({ name: z.string() })).optional(),
      paymentPolicyId: digits.optional(),
      returnPolicyId: digits.optional(),
      fulfillmentPolicyId: digits.optional()
    });
    const r = t.json(
      res,
      op,
      z.object({
        next: z.string().optional(),
        total: z.int().optional(),
        paymentPolicies: z.array(entry).optional(),
        fulfillmentPolicies: z.array(entry).optional(),
        returnPolicies: z.array(entry).optional()
      }),
      secrets()
    );
    const rows = r[`${kind}Policies`];
    if (!rows || r.next || (r.total !== undefined && rows.length !== r.total))
      throw invalidResponse(op, 'incomplete eBay business policy list');
    return rows.map((p) => {
      const id = p[`${kind}PolicyId`];
      if (!id || p.marketplaceId !== marketplace) throw invalidResponse(op, 'inconsistent eBay business policy scope');
      return {
        kind,
        id,
        name: p.name,
        marketplaceId: p.marketplaceId,
        categoryTypes: (p.categoryTypes ?? []).map((c) => c.name)
      };
    });
  };
}
export const mediaOrigin = (environment: 'production' | 'sandbox') =>
  environment === 'production' ? 'https://apim.ebay.com' : 'https://apim.sandbox.ebay.com';
const imageId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
export const imagePath = (id: string) => {
  if (!imageId.safeParse(id).success) throw invalidInput('invalid EPS image identifier');
  return '/commerce/media/v1_beta/image/' + id;
};
const epsUrl = z.url({ protocol: /^https$/ }).refine((s) => {
  const u = new URL(s);
  return !u.username && !u.password;
});
export function mediaResult(r: HttpResult, op: string, id: string, t: Transport, secrets: string[]) {
  const v = t.json(
    r,
    op,
    z.object({
      imageUrl: epsUrl,
      expirationDate: z.iso.datetime({ offset: true }).optional(),
      maxDimensionImageUrl: epsUrl.optional()
    }),
    secrets
  );
  return { id, url: v.imageUrl, expiresAt: v.expirationDate ?? null, maxDimensionUrl: v.maxDimensionImageUrl ?? null };
}
export function uploadedImage(r: HttpResult, origin: string, t: Transport, secrets: string[]) {
  const op = 'media.upload';
  if (r.status !== 201) {
    if (r.status < 200 || r.status >= 300) throw t.refusal(r, op, secrets);
    throw invalidResponse(op, 'unconfirmed EPS upload');
  }
  const loc = URL.parse(r.header('location') ?? '');
  const id = loc?.pathname.split('/').pop() ?? '';
  if (
    !loc ||
    loc.origin !== origin ||
    loc.username ||
    loc.password ||
    loc.search ||
    loc.hash ||
    !imageId.safeParse(id).success ||
    loc.pathname !== imagePath(id)
  )
    throw invalidResponse(op, 'invalid EPS upload location');
  return mediaResult(r, op, id, t, secrets);
}
export type EbayUploadImage = { bytes: Uint8Array; type: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' };
export function imageForm(image: EbayUploadImage) {
  const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' };
  if (
    !image ||
    !Object.hasOwn(extensions, image.type) ||
    !(image.bytes instanceof Uint8Array) ||
    image.bytes.length < 1 ||
    image.bytes.length > 12 * 1024 * 1024
  )
    throw invalidInput('invalid image type or size');
  const form = new FormData();
  form.set('image', new Blob([new Uint8Array(image.bytes)], { type: image.type }), `listing.${extensions[image.type]}`);
  return form;
}
