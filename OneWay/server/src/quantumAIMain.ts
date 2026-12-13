// Keep process startup separate from the service factory. Bundling the Mac
// launcher must not also start an imported service a second time.
import { startQuantumAIService } from "./services/quantumAIService";

startQuantumAIService();
