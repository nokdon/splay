process.once("SIGUSR2", () => {
  throw new Error("Uncaught error fixture");
});
