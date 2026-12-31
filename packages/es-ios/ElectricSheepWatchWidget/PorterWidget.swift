import AppIntents
import SwiftUI
import WidgetKit

/// Smart Stack widget: its main button opens the ask screen already listening, so from the watch
/// face a double pinch opens the Smart Stack and a second one starts talking to Porter.
struct PorterEntry: TimelineEntry { let date: Date }

struct PorterProvider: TimelineProvider {
    func placeholder(in context: Context) -> PorterEntry { PorterEntry(date: .now) }
    func getSnapshot(in context: Context, completion: @escaping (PorterEntry) -> Void) { completion(PorterEntry(date: .now)) }
    func getTimeline(in context: Context, completion: @escaping (Timeline<PorterEntry>) -> Void) { completion(Timeline(entries: [PorterEntry(date: .now)], policy: .never)) }
}

struct PorterWidgetView: View {
    @Environment(\.widgetFamily) var family
    var body: some View {
        switch family {
        case .accessoryCircular:
            Button(intent: ListenIntent()) { Image(systemName: "mic.fill").font(.title3) }
                .buttonStyle(.plain).primaryPinch()
        default:
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("Porter").font(.headline)
                    Text("Pinch to talk").font(.caption2).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Button(intent: ListenIntent()) {
                    Image(systemName: "mic.fill").font(.title3).frame(width: 40, height: 40).background(Circle().fill(.blue.opacity(0.35)))
                }
                .buttonStyle(.plain).primaryPinch()
            }
        }
    }
}

extension View {
    @ViewBuilder func primaryPinch() -> some View {
        if #available(watchOS 11.0, *) { handGestureShortcut(.primaryAction) } else { self }
    }
}

@main
struct PorterWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "ai.opencode.sheep.porter", provider: PorterProvider()) { _ in
            PorterWidgetView().containerBackground(.fill.tertiary, for: .widget).widgetURL(URL(string: "sheep://listen"))
        }
        .configurationDisplayName("Talk to Porter")
        .description("Opens Electric Sheep listening.")
        .supportedFamilies([.accessoryRectangular, .accessoryCircular])
    }
}
