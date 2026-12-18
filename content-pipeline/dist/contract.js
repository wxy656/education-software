import { validateContract } from "@education-software/contracts";
export function checkContract(name, value, context) {
    const result = validateContract(name, value);
    if (!result.ok)
        throw new Error(`${context}: ${result.errors.join("; ")}`);
}
