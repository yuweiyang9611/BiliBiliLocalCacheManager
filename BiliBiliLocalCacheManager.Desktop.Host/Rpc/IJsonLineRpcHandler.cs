using System.Text.Json;

namespace BiliBiliLocalCacheManager.Desktop.Host.Rpc;

internal interface IJsonLineRpcHandler
{
    event EventHandler<HostProgressEvent>? ProgressReported;

    Task<object?> DispatchAsync(
        string requestId,
        string method,
        JsonElement parameters,
        CancellationToken cancellationToken);
}
