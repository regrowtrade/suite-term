export default function MainSectionLoading() {
  return (
    <div className="space-y-4 animate-pulse" aria-busy="true" aria-label="Cargando sección">
      <div className="console-panel p-5 flex items-center justify-between gap-4">
        <div className="space-y-2 flex-1 max-w-md">
          <div className="h-6 w-48 console-skeleton" />
          <div className="h-3 w-72 max-w-full console-skeleton" />
        </div>
        <div className="h-8 w-28 console-skeleton" />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="console-panel p-4 h-24 console-skeleton" />
        <div className="console-panel p-4 h-24 console-skeleton" />
        <div className="console-panel p-4 h-24 console-skeleton" />
      </div>
      <div className="console-panel p-5 h-64 console-skeleton" />
    </div>
  );
}
