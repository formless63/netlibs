/**
 * Resale economics: landed cost and cost allocation for acquisitions, fee
 * rules, expected sale economics with break-even and target prices,
 * scenarios and comparisons, and realized profit after refunds and returns.
 *
 * Pure and browser-safe. Money is exact: decimal strings in and out, `bigint`
 * inside, a stated currency exponent and rounding mode on every call, and no
 * currency conversion. `null` means unknown and is never read as zero.
 */
export {
  ACQUISITION_COST_KINDS,
  ALLOCATION_BASES,
  allocate,
  costBasisForUnits,
  landedCost,
  type AcquisitionCost,
  type AcquisitionCostKind,
  type AcquisitionLine,
  type AllocateOptions,
  type Allocation,
  type AllocationBasis,
  type CostAllocationDetail,
  type CostBasisForUnitsOptions,
  type CostComponents,
  type LandedCostFigures,
  type LandedCostInput,
  type LandedCostLine,
  type LandedCostResult
} from './allocate.ts';
export {
  FEE_BASIS_PARTS,
  FEE_CATEGORIES,
  calculateFees,
  type FeeAmounts,
  type FeeBasisPart,
  type FeeCategory,
  type FeeLine,
  type FeeResult,
  type FeeRule
} from './fees.ts';
export {
  compareSales,
  estimateSale,
  estimateScenarios,
  priceSensitivity,
  quantitySensitivity,
  type ExpectedReturns,
  type NamedEstimate,
  type PriceRange,
  type SaleChanges,
  type SaleComparison,
  type SaleEstimate,
  type SaleFigures,
  type SaleInput,
  type SaleOption,
  type SaleScenario,
  type SaleTax,
  type SensitivityResult,
  type SignedAmount,
  type TaxInput
} from './estimate.ts';
export { breakEvenPrice, targetPrice, type PriceSolution, type PriceTarget } from './solve.ts';
export { reconcileSale, type ActualFee, type ActualFigures, type ActualSaleInput, type ActualSaleResult, type Refund } from './actual.ts';
export {
  ISSUE_CODES,
  ROUNDING_MODES,
  ResaleEconomicsError,
  type Currency,
  type InvalidResult,
  type Issue,
  type IssueCode,
  type Quantity,
  type RoundingMode
} from './input.ts';
