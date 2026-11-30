const oneDecimalFormatter = new Intl.NumberFormat("fr-FR", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

export function formatDecimal(value: number): string {
  return oneDecimalFormatter.format(value);
}

export function formatPercent(value: number): string {
  return `${formatDecimal(value * 100)} %`;
}
