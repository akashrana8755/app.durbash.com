/** Customer deployments always use authenticated server storage. */
export const isLoanDeployment = import.meta.env.VITE_LOAN_DEPLOYMENT === "true";
