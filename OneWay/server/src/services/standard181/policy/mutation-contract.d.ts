export interface StandardMutationBridge {
  readonly mode: "configured" | "disabled";
  withOwners<T>(owners: string[], action: () => Promise<T> | T): Promise<T>;
}
