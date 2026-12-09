import { validateContract, type ContractName } from "@education-software/contracts";

export function checkContract(name: ContractName, value: unknown, context: string): void {
  const result = validateContract(name, value);
  if (!result.ok) throw new Error(`${context}: ${result.errors.join("; ")}`);
}
