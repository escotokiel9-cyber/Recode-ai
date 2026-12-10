import type { AnalysisMetrics } from '../../src/types.ts';

export type ProgressCallback = (percent: number, detail: string) => void;

export interface BaseAnalyzer {
  readonly name: string;
  readonly supportedFormats: string[];
  canHandle(filePath: string, detectedFormat: string): boolean;
  analyze(
    inputFile: string,
    outputDir: string,
    workDir: string,
    detectedFormat: string,
    progress: ProgressCallback
  ): Promise<AnalysisMetrics>;
}

export class AnalyzerRegistry {
  private readonly analyzers: BaseAnalyzer[] = [];

  register(analyzer: BaseAnalyzer): void {
    this.analyzers.push(analyzer);
  }

  resolve(filePath: string, detectedFormat: string): BaseAnalyzer | null {
    for (const analyzer of this.analyzers) {
      if (analyzer.canHandle(filePath, detectedFormat)) {
        return analyzer;
      }
    }
    return null;
  }

  listFormats(): string[] {
    return this.analyzers.flatMap((a) => a.supportedFormats);
  }
}
