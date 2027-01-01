declare module "plotly.js-dist-min" {
  interface PlotlyModule {
    react(
      root: HTMLElement,
      data: unknown[],
      layout?: Record<string, unknown>,
      config?: Record<string, unknown>,
    ): Promise<unknown>;
    purge(root: HTMLElement): void;
    Plots: {
      resize(root: HTMLElement): void;
    };
  }
  const Plotly: PlotlyModule;
  export default Plotly;
}
