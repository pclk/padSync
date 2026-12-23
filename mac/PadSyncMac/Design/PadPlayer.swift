import AVKit
import PadModel
import SwiftUI

/// Both the source preview and a cited lecture use the same transport.
struct PadPlayer: View {
    let player: AVPlayer
    @State private var expanded = false
    @State private var speed: Float = 1

    var body: some View {
        ZStack {
            Color.black
            if !expanded { playback }
        }
        .padSheet(isPresented: $expanded) {
            playback.frame(minWidth: 560, idealWidth: 960, minHeight: 360, idealHeight: 640)
        }
    }

    private var playback: some View {
        VStack(spacing: 0) {
            PlayerSurface(player: player).frame(maxWidth: .infinity, maxHeight: .infinity).background(Color.black)
            PlayerTransport(player: player, speed: $speed, expanded: $expanded)
        }
    }
}

private struct PlayerTransport: View {
    let player: AVPlayer
    @Binding var speed: Float
    @Binding var expanded: Bool
    @State private var volumeOpen = false
    @State private var volume = 1.0

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { _ in
            let duration = player.currentItem?.duration.seconds ?? 0
            let elapsed = player.currentTime().seconds
            let available = duration.isFinite && duration > 0
            let seconds = elapsed.isFinite ? max(0, elapsed) : 0
            let playing = player.rate != 0
            HStack(spacing: 5) {
                Button {
                    if playing { player.pause() }
                    else {
                        if available && seconds >= duration { player.seek(to: .zero) }
                        player.playImmediately(atRate: speed)
                    }
                } label: { Image(systemName: playing ? "pause.fill" : "play.fill") }
                    .accessibilityLabel(playing ? "Pause" : "Play")
                Text(Citations.clock(seconds)).font(Pad.numbers()).foregroundStyle(Pad.textBody)
                PadSlider(value: Binding(get: { seconds }, set: { time in
                    player.seek(to: CMTime(seconds: time, preferredTimescale: 600))
                }), range: 0...(available ? duration : 1), step: 0.1)
                    .disabled(!available).accessibilityLabel("Playback position").accessibilityValue(Citations.clock(seconds))
                if available { Text(Citations.clock(duration)).font(Pad.numbers()).foregroundStyle(Pad.textMuted) }
                Button {
                    volume = player.isMuted ? 0 : Double(player.volume)
                    volumeOpen.toggle()
                } label: {
                    Image(systemName: player.isMuted || player.volume == 0 ? "speaker.slash" : "speaker.wave.2")
                }.accessibilityLabel("Sound and speed")
                    .popover(isPresented: $volumeOpen) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Volume").font(Pad.smMedium)
                            PadSlider(value: $volume, range: 0...1, step: 0.01).accessibilityLabel("Volume")
                                .onChange(of: volume) { _, value in
                                    player.isMuted = false
                                    player.volume = Float(value)
                                }
                            PadSelect(selection: $speed, options: [Float(0.5), 0.75, 1, 1.25, 1.5, 1.75, 2].map {
                                ($0, $0.formatted() + "×")
                            }, title: "Speed", expands: true)
                            .onChange(of: speed) { _, value in if player.rate != 0 { player.rate = value } }
                        }.frame(width: 180).padding(14).background(Pad.surface)
                    }
                Button { expanded.toggle() } label: {
                    Image(systemName: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                }.accessibilityLabel(expanded ? "Return to preview" : "Expand recording")
            }
            .buttonStyle(.padIcon).padding(6).background(Pad.surface)
        }
    }
}

private struct PlayerSurface: NSViewRepresentable {
    let player: AVPlayer
    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.controlsStyle = .none
        return view
    }
    func updateNSView(_ view: AVPlayerView, context: Context) {
        if view.player !== player { view.player = player }
    }
}
