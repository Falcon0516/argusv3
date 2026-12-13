export default function AgentsLoading() {
  return (
    <div className="space-y-4" aria-busy="true">
      <div className="h-12 rounded-xl border border-argus-line bg-argus-panel/60" />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,62fr)_minmax(0,38fr)]">
        <div className="h-[480px] rounded-xl border border-argus-line bg-argus-panel/60" />
        <div className="h-[480px] rounded-xl border border-argus-line bg-argus-panel/60" />
      </div>
    </div>
  );
}
